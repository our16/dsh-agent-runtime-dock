/**
 * DSH Agent Driver Contract — design-only type definitions (v0.1 draft).
 *
 * Target host: DeepSeek Harness 0.3.0-rc.5.
 * These declarations are NOT compiled or shipped; they document the contract
 * described in docs/01-agent-driver-contract.md.
 */

import type { Context } from '@deepseek-ai/cordis'
import type {
  Agent,
  AgentHandle,
  CreateAgentOptions,
  ModelSelection,
  SessionAccess,
  SessionData,
  SessionId,
  SessionOrigin,
  SessionStartSource,
  ToolCallId,
  TurnEndReason,
  UserMessage,
} from '@deepseek-ai/dsh-session/types'
import type { AgentRegistry } from '@deepseek-ai/dsh-agent'
import type { ToolExecutionResult } from '@deepseek-ai/dsh-tools'
import type { ApprovalOutcome } from '@deepseek-ai/dsh-user-approval'
import type { ToolOutputDefinition } from '@deepseek-ai/dsh-tools'

/* ------------------------------------------------------------------ */
/* Versioning & levels                                                  */
/* ------------------------------------------------------------------ */

/** Contract semver. Bump minor for additive, major for breaking changes. */
export const CONTRACT_VERSION: '0.1.0'

/** Driver compatibility level. L0 is a model adapter, NOT a driver level. */
export type CompatLevel = 'L1' | 'L2' | 'L3'

/** Claimed compatibility must not exceed the level derived from capabilities. */
export type DriverLevelMismatchPolicy = 'reject' | 'warn'

/* ------------------------------------------------------------------ */
/* Manifest & capabilities                                              */
/* ------------------------------------------------------------------ */

export type DriverHostPermission =
  | 'session.read'
  | 'session.appendKnown'
  | 'session.pluginRecord'
  | 'tools.list'
  | 'tools.execute'
  | 'approval.request'
  | 'userQuestions.ask'
  | 'attachments.read'
  | 'models.read'
  | 'web.register'
  | 'workspace.attach'
  | 'sessionTitle.write'

export interface DriverCapabilities {
  readonly session: {
    readonly create: boolean
    /** Required for L1. */
    readonly resume: boolean
    /** Required for L1. */
    readonly createFromData: boolean
    readonly importNative: boolean
    readonly forkNative: 'native' | 'seed' | 'unsupported'
    readonly listNative: boolean
    readonly deleteNative: boolean
  }
  readonly events: {
    readonly canonical: true
    /**
     * Driver wants Dock-managed `plugin:agent-driver/*` ignorable records
     * (subject to DSH 0.3 policy confirmation). Must remain functional when false.
     */
    readonly persistedPluginRecords: boolean
    readonly nativeToolActivity: boolean
  }
  readonly tools: {
    readonly hostBridge: 'none' | 'declared' | 'full'
    readonly nativeTools: boolean
    readonly parallelCalls: boolean
    readonly additionalContexts: boolean
  }
  readonly permissions: {
    readonly approval: boolean
    readonly callIdCorrelation: boolean
    readonly policyMapping: boolean
    readonly userQuestions: boolean
  }
  readonly input: {
    readonly text: true
    readonly images: boolean
    readonly attachments: boolean
    readonly mediaTypes?: readonly string[]
  }
  readonly models: {
    readonly selection: boolean
    readonly dynamicDirectory: boolean
    readonly effort?: boolean
  }
  readonly lifecycle: {
    readonly interrupt: boolean
    readonly steer: boolean
    readonly inject?: boolean
    readonly followupQueue: boolean
    readonly maintenance: boolean
    readonly cancelOnDispose: boolean
  }
  readonly native: {
    readonly configSources: boolean
    readonly plugins: boolean
    readonly hooks: boolean
    readonly mcpServers: boolean
    readonly redaction: boolean
    readonly uiActivityProjection: boolean
  }
  /** Optional tri-state contract groups (v0.2 additive; defaults to unsupported). */
  readonly interaction?: {
    readonly steerModes?: 'none' | 'current-turn' | 'cross-turn'
    readonly questionModes?: 'none' | 'blocking' | 'timed'
  }
  readonly transcript?: {
    readonly alignment?: 'partial' | 'aligned'
    readonly independentRebuild?: boolean
  }
  readonly extension?: {
    readonly hostToolBridge?: 'none' | 'declared' | 'full'
    readonly hooks?: 'none' | 'partial' | 'full'
    readonly mcpServers?: 'none' | 'partial' | 'full'
    readonly plugins?: 'none' | 'partial' | 'full'
  }
}

export interface DriverManifest {
  /** /^[a-z0-9][a-z0-9._-]*$/ — globally unique. */
  readonly id: string
  readonly displayName: string
  /** Driver package semver. */
  readonly version: string
  /** Semver range against CONTRACT_VERSION. */
  readonly contractVersion: string
  readonly runtime?: {
    readonly kind: string
    readonly minVersion?: string
    readonly testedVersions?: readonly string[]
  }
  /** Declared level; Dock checks it against deriveCompatLevel(capabilities). */
  readonly compatLevel: CompatLevel
  readonly capabilities: DriverCapabilities
  readonly permissions?: readonly DriverHostPermission[]
}

/** L2 required flags; L3 additionally requires all native flags + passing L3 suite. */
export function deriveCompatLevel(caps: DriverCapabilities): CompatLevel | 'L0' | 'unverifiable'

/* ------------------------------------------------------------------ */
/* Session link                                                         */
/* ------------------------------------------------------------------ */

export interface DriverSessionLink {
  readonly version: 1
  readonly dshSessionId: SessionId
  readonly driverId: string
  readonly runtimeKind: string
  /** Native execution-session id; null until the native session exists. */
  readonly nativeSessionId: string | null
  readonly nativeCwd?: string
  readonly nativeFormatVersion?: string
  readonly resumeToken?: string
  readonly bindingMode: 'created' | 'resumed' | 'imported'
  readonly configFingerprint: string
  readonly importState?: 'reserved' | 'session-created' | 'hydrated' | 'attached' | 'committed'
  readonly nativeForkOf?: string
  readonly createdAt: number
  readonly lastUsedAt: number
  readonly extra?: Readonly<Record<string, unknown>>
}

/* ------------------------------------------------------------------ */
/* Driver options & handles                                             */
/* ------------------------------------------------------------------ */

export interface DriverCreateOptions {
  readonly sessionId: SessionId
  readonly cwd: string
  readonly agentPreset?: string
  readonly driverConfig?: unknown
  readonly signal?: AbortSignal
  readonly meta?: {
    readonly parentSession?: SessionId
    readonly isSeeded?: boolean
    readonly origin?: SessionOrigin
    readonly delegationDepth?: number
  }
}

export interface DriverResumeOptions {
  readonly sessionId: SessionId
  /** Validated by Dock: link.driverId must equal this driver's manifest.id. */
  readonly link: DriverSessionLink
  readonly agentPreset?: string
  readonly driverConfig?: unknown
  readonly signal?: AbortSignal
}

export interface DriverCreateFromDataOptions {
  readonly mode: 'create' | 'restore'
  readonly agentPreset?: string
  readonly driverConfig?: unknown
  readonly signal?: AbortSignal
}

export interface DriverAgentHandle {
  readonly agent: Agent
  readonly link: DriverSessionLink
  readonly runtime: DriverSessionRuntime
  dispose(): Promise<void>
}

export interface DriverSessionRuntime {
  send(input: DriverTurnInput): Promise<void>
  steer?(input: DriverTurnInput): Promise<void>
  interrupt(reason: DriverInterruptReason): Promise<void>
  resolvePermission?(requestId: string, decision: DriverPermissionDecision): Promise<void>
  resolveQuestion?(requestId: string, answer: DriverQuestionAnswer): Promise<void>
  snapshot?(): Promise<DriverSessionSnapshot>
  dispose(): Promise<void>
}

export interface DriverTurnInput {
  readonly messages: readonly UserMessage[]
  readonly modelSelection: Readonly<ModelSelection> | null
  readonly hostTools: readonly HostToolDescriptor[]
  readonly policy: EffectivePermissionPolicy
  readonly turn: number
  readonly signal: AbortSignal
}

export type DriverInterruptReason =
  | { readonly kind: 'user' }
  | { readonly kind: 'parent' }
  | { readonly kind: 'disposed' }
  | { readonly kind: 'hook'; readonly reason: string }

export interface DriverSessionSnapshot {
  readonly driverId: string
  readonly nativeSessionId: string | null
  readonly status: 'idle' | 'running' | 'error' | 'disposed'
  readonly lastError?: string
}

/* ------------------------------------------------------------------ */
/* Driver interface (registered with Dock)                              */
/* ------------------------------------------------------------------ */

export interface AgentDriver {
  readonly manifest: DriverManifest
  initialize?(host: DriverHost): Promise<void>
  createAgent(ownerCtx: Context, options: DriverCreateOptions): Promise<DriverAgentHandle>
  resume(ownerCtx: Context, options: DriverResumeOptions): Promise<DriverAgentHandle>
  createFromData(
    ownerCtx: Context,
    data: SessionData,
    options: DriverCreateFromDataOptions,
  ): Promise<DriverAgentHandle>
  dispose(): Promise<void>
}

export interface DriverHost {
  readonly contractVersion: string
  readonly registry: AgentRegistry
  readonly logger: DriverLogger
  /** Registration of the dock's own service name used by driver plugins. */
  readonly serviceName: 'agentRuntimeDock'
}

export interface DriverLogger {
  debug(message: string, meta?: Record<string, unknown>): void
  info(message: string, meta?: Record<string, unknown>): void
  warn(message: string, meta?: Record<string, unknown>): void
  error(message: string, meta?: Record<string, unknown>): void
}

/* ------------------------------------------------------------------ */
/* Per-session bridge provided by Dock to Driver                        */
/* ------------------------------------------------------------------ */

export interface DriverSessionBridge {
  readonly sessionId: SessionId
  readonly link: DriverSessionLink
  /** Emit a canonical event input; Dock fills eventId/seq/timestamp if absent. */
  emit(event: DriverEventInput): void
  /** Dock calls ctx.approval.request inside the open turn (with callId when given). */
  requestPermission(req: DriverPermissionRequest): Promise<DriverPermissionDecision>
  /** Dock calls ctx.userQuestions.ask. */
  askUser(req: DriverQuestionRequest): Promise<DriverQuestionAnswer>
  getHostTools(): readonly HostToolDescriptor[]
  executeHostTool(call: HostToolCall): Promise<HostToolResult>
  getPolicy(): EffectivePermissionPolicy
  getModelSelection(): Readonly<ModelSelection> | null
  /**
   * Optional: persist a `plugin:${string}` ignorable record via Dock.
   * Drivers MUST work when this is absent.
   */
  appendPluginRecord?(type: `plugin:${string}`, data: unknown): void
  log(level: 'debug' | 'info' | 'warn' | 'error', message: string, meta?: Record<string, unknown>): void
}

/* ------------------------------------------------------------------ */
/* Permission policy & approval                                         */
/* ------------------------------------------------------------------ */

export interface EffectivePermissionPolicy {
  readonly approvalPolicy: 'ask' | 'never'
  readonly sandbox: string
  readonly preset?: string
}

export interface DriverPermissionRequest {
  /** Required to correlate with an already presented tool call whenever available. */
  readonly callId?: ToolCallId
  readonly toolName: string
  readonly origin: 'host' | 'native'
  readonly reason?: string
  readonly input?: unknown
  readonly signal?: AbortSignal
  readonly requestId?: string
}

export interface DriverPermissionDecision {
  readonly action: 'allow-once' | 'deny'
  readonly message?: string
  readonly updatedInput?: unknown
}

/** Mapping from 0.3 ApprovalOutcome: only 'allowed-once' grants. */
export type ApprovalOutcomeMapping = ApprovalOutcome

export interface DriverQuestionRequest {
  readonly requestId?: string
  readonly questions: readonly DriverQuestion[]
  readonly signal?: AbortSignal
}

export interface DriverQuestion {
  readonly id?: string
  readonly header?: string
  readonly question: string
  readonly options?: readonly { readonly label: string; readonly description?: string }[]
  readonly multiSelect?: boolean
}

export interface DriverQuestionAnswer {
  readonly answers: Readonly<Record<string, string | readonly string[]>>
}

/* ------------------------------------------------------------------ */
/* Host Tool Bridge                                                     */
/* ------------------------------------------------------------------ */

export interface HostToolDescriptor {
  /** Host tool name understood by ctx.tools. */
  readonly name: string
  /** Runtime-facing qualified name, e.g. mcp__dsh__<name> for Claude. */
  readonly qualifiedName: string
  readonly description: string
  /** JSON Schema for model arguments (from the 0.3 ToolDefinition). */
  readonly parameters: Readonly<Record<string, unknown>>
  readonly output?: ToolOutputDefinition | Readonly<Record<string, unknown>>
  readonly annotations?: {
    readonly readOnly?: boolean
    readonly parallelSafe?: boolean
  }
}

export interface HostToolCall {
  readonly callId: ToolCallId
  readonly name: string
  readonly arguments: unknown
  readonly signal: AbortSignal
  readonly turn: number
  readonly step: number
}

export interface HostToolResult {
  readonly callId: ToolCallId
  readonly isError: boolean
  readonly content: readonly unknown[]
  readonly structured?: unknown
  readonly additionalContexts?: readonly UserMessage[]
  readonly concluded?: boolean
  /** Raw 0.3 ToolExecutionResult for lossless adapter mapping. */
  readonly raw?: ToolExecutionResult
}

/* ------------------------------------------------------------------ */
/* Events (see agent-events.d.ts for the event map)                     */
/* ------------------------------------------------------------------ */

export interface DriverNativeRef {
  readonly runtime: string
  readonly type: string
  readonly id?: string
  /** Lossless original payload (size-capped/diagnostic; never executable). */
  readonly raw?: unknown
}

export interface DriverEventInput {
  readonly version?: 1
  readonly eventId?: string
  readonly turnId?: string
  readonly step?: number
  readonly timestamp?: number
  readonly type: string
  readonly payload: unknown
  readonly native?: DriverNativeRef
}

export interface DriverSessionBinding {
  readonly version: 1
  readonly sessionId: SessionId
  readonly driverId: string
  readonly bindingMode: 'explicit' | 'default' | 'preset' | 'resume'
  readonly boundAt: number
}

/* ------------------------------------------------------------------ */
/* Registry (documented shape; implemented in src/registry.mjs)         */
/* ------------------------------------------------------------------ */

export interface DriverRegistryLike {
  register(driver: AgentDriver): () => void
  unregister(id: string): boolean
  get(id: string): AgentDriver | undefined
  require(id: string): AgentDriver
  has(id: string): boolean
  list(): readonly DriverSummary[]
}

export interface DriverSummary {
  readonly id: string
  readonly displayName: string
  readonly version: string
  readonly compatLevel: CompatLevel
  readonly runtimeKind?: string
}

/* ------------------------------------------------------------------ */
/* Error codes                                                          */
/* ------------------------------------------------------------------ */

export type DriverErrorCode =
  | 'DRIVER_UNKNOWN'
  | 'DRIVER_MISSING'
  | 'DRIVER_INVALID'
  | 'DRIVER_DUPLICATE'
  | 'DRIVER_SWITCH_FORBIDDEN'
  | 'DRIVER_LINK_MISSING'
  | 'DRIVER_LINK_MISMATCH'
  | 'DRIVER_RESUME_FAILED'
  | 'DRIVER_CREATE_FAILED'
  | 'DRIVER_TURN_FAILED'
  | 'DRIVER_INTERRUPT_FAILED'
  | 'DRIVER_CAPABILITY_UNSUPPORTED'
  | 'HOST_TOOL_UNKNOWN'
  | 'HOST_TOOL_DENIED'
  | 'HOST_TOOL_FAILED'
  | 'APPROVAL_OUTSIDE_TURN'
  | 'CONTRACT_VERSION_UNSUPPORTED'
  | 'COMPAT_LEVEL_MISMATCH'

/* ------------------------------------------------------------------ */
/* Notes on 0.3 host types used above                                   */
/* ------------------------------------------------------------------ */

/**
 * - AgentFactory (official): createAgent(ownerCtx, CreateAgentOptions),
 *   resume(ownerCtx, ResumeAgentOptions),
 *   createFromData(ownerCtx, SessionData, CreateAgentFromDataOptions)
 *   (dsh-agent/src/index.ts:204-250). Dock adapts AgentDriver to this shape.
 * - Agent runtime surface: options/session/model/inbox/status/ctx/cancel/
 *   whenIdle/runMaintenance/send/followup/steer/inject
 *   (dsh-agent/src/runtime-types.ts:190-273). Provided by Dock Scaffold.
 * - SessionPersistence: create/open/flush/stat/list; list() returns
 *   SessionPersistenceSnapshot[] (header at snapshot.header).
 * - ApprovalService.request must run inside an open turn; outcomes:
 *   'allowed-once' | 'rejected' | 'cancelled' | 'unavailable'.
 * - ToolCallBlock: { type: 'tool-call', id, name, arguments: string }.
 */
export type HostReference = AgentHandle | CreateAgentOptions | SessionAccess | SessionStartSource | TurnEndReason
