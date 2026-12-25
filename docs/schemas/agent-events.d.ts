/**
 * Canonical Agent Driver event vocabulary — design-only (v0.1 draft).
 * Target host: DeepSeek Harness 0.3.0-rc.5.
 *
 * Envelope invariants:
 *  - eventId globally unique; seq monotonic per DSH session (assigned by Dock).
 *  - sessionId == owning DSH Session; driverId == link.driverId.
 *  - nativeSessionId matches the persisted link (null until link is complete).
 *  - timestamp is host clock (epoch ms); native time stays inside native.raw.
 *  - unknown native events are preserved as `driver.raw` with native.raw.
 */

import type { SessionId, ToolCallId, TurnEndReason, UserMessage } from '@deepseek-ai/dsh-session/types'
import type { ContentBlock, JsonValue } from '@deepseek-ai/dsh-llm/types'
import type { DriverNativeRef } from './agent-driver'

/* ------------------------------------------------------------------ */
/* Envelope                                                             */
/* ------------------------------------------------------------------ */

export interface CanonicalEventEnvelope<T extends CanonicalEventType = CanonicalEventType> {
  readonly version: 1
  readonly eventId: string
  readonly sessionId: SessionId
  readonly driverId: string
  readonly nativeSessionId: string | null
  readonly turnId?: string
  readonly step?: number
  readonly seq: number
  readonly timestamp: number
  readonly type: T
  readonly payload: CanonicalEventPayloadMap[T]
  readonly native?: DriverNativeRef
}

/* ------------------------------------------------------------------ */
/* Event types & payloads                                               */
/* ------------------------------------------------------------------ */

export type CanonicalEventType =
  | 'session.started'
  | 'session.resumed'
  | 'session.disposed'
  | 'session.error'
  | 'agent.started'
  | 'agent.status.changed'
  | 'agent.idle'
  | 'agent.error'
  | 'turn.started'
  | 'step.started'
  | 'turn.completed'
  | 'step.completed'
  | 'user.message'
  | 'agent.message.delta'
  | 'agent.message.completed'
  | 'agent.reasoning.delta'
  | 'agent.reasoning.completed'
  | 'input.steered'
  | 'execution.interrupted'
  | 'tool.started'
  | 'tool.arguments.delta'
  | 'tool.completed'
  | 'tool.failed'
  | 'tool.cancelled'
  | 'tool.approval.required'
  | 'tool.approval.resolved'
  | 'user.question.required'
  | 'user.question.answered'
  | 'driver.raw'

export type ToolOrigin = 'host' | 'native'

export interface DriverErrorInfo {
  readonly code?: string
  readonly message: string
  readonly details?: JsonValue
}

export interface CanonicalEventPayloadMap {
  'session.started': {
    readonly cwd?: string
    readonly driverVersion: string
    readonly runtimeKind?: string
    readonly bindingMode: 'created' | 'resumed' | 'imported'
  }
  'session.resumed': {
    readonly nativeSessionId: string | null
    readonly resumedFrom: 'persisted' | 'native-import'
  }
  'session.disposed': { readonly reason: 'user' | 'disposed' | 'error' }
  'session.error': { readonly error: DriverErrorInfo; readonly fatal: boolean }

  'agent.started': { readonly sessionId: SessionId }
  'agent.status.changed': { readonly status: 'idle' | 'running' }
  'agent.idle': { readonly turn?: number }
  'agent.error': { readonly error: DriverErrorInfo; readonly turn?: number }

  'turn.started': { readonly turn: number; readonly trigger: 'user' | 'steer' | 'wake' }
  'step.started': { readonly turn: number; readonly step: number }
  'turn.completed': { readonly turn: number; readonly reason: TurnEndReason; readonly error?: DriverErrorInfo }
  'step.completed': { readonly turn: number; readonly step: number; readonly hasToolCalls: boolean }

  'user.message': { readonly message: UserMessage }
  'agent.message.delta': { readonly itemId: string; readonly delta: string; readonly messageId?: string }
  'agent.message.completed': {
    readonly itemId: string
    readonly messageId?: string
    readonly content: readonly ContentBlock[]
  }
  'agent.reasoning.delta': { readonly itemId: string; readonly delta: string }
  'agent.reasoning.completed': {
    readonly itemId: string
    readonly content: readonly ContentBlock[]
  }
  'input.steered': {
    readonly turnId: string
    readonly steerSeq: number
    readonly mode: 'steer' | 'inject'
    readonly status: 'acknowledged' | 'rejected' | 'timed-out' | 'cancelled'
  }
  'execution.interrupted': {
    readonly turnId: string
    readonly reason: string
  }

  'tool.started': {
    readonly origin: ToolOrigin
    readonly callId: ToolCallId
    readonly toolName: string
    readonly qualifiedName?: string
    readonly arguments?: unknown
    readonly nativeToolName?: string
  }
  'tool.arguments.delta': {
    readonly origin: ToolOrigin
    readonly callId: ToolCallId
    readonly argumentsDelta: string
  }
  'tool.completed': {
    readonly origin: ToolOrigin
    readonly callId: ToolCallId
    readonly toolName: string
    readonly isError: false
    readonly content: readonly ContentBlock[]
    readonly structured?: JsonValue
    readonly additionalContexts?: readonly UserMessage[]
    readonly concluded?: boolean
    readonly durationMs?: number
  }
  'tool.failed': {
    readonly origin: ToolOrigin
    readonly callId: ToolCallId
    readonly toolName: string
    readonly error: DriverErrorInfo
    readonly content?: readonly ContentBlock[]
  }
  'tool.cancelled': {
    readonly origin: ToolOrigin
    readonly callId?: ToolCallId
    readonly toolName?: string
    readonly reason?: string
  }
  'tool.approval.required': {
    readonly requestId: string
    readonly origin: ToolOrigin
    readonly callId?: ToolCallId
    readonly toolName: string
    readonly reason?: string
  }
  'tool.approval.resolved': {
    readonly requestId: string
    readonly origin: ToolOrigin
    readonly callId?: ToolCallId
    readonly toolName?: string
    readonly outcome: 'allowed-once' | 'rejected' | 'cancelled' | 'unavailable'
  }

  'user.question.required': {
    readonly requestId: string
    readonly questions: readonly {
      readonly id?: string
      readonly header?: string
      readonly question: string
      readonly options?: readonly { readonly label: string; readonly description?: string }[]
      readonly multiSelect?: boolean
    }[]
  }
  'user.question.answered': {
    readonly requestId: string
    readonly answers: Readonly<Record<string, string | readonly string[]>>
  }

  'driver.raw': {
    readonly nativeType: string
    readonly native: DriverNativeRef
  }
}

/* ------------------------------------------------------------------ */
/* Persistence rules (normative)                                        */
/* ------------------------------------------------------------------ */

/**
 * - Persisted DSH known events only:
 *   request/header, turn/start, turn/end, step/start, step/end,
 *   user/message, assistant/message, assistant/attempt,
 *   tool/call, tool/result (written by ctx.tools.execute with `log`),
 *   approval/asked, approval/decided, sandbox/mode, approval/policy,
 *   permission/preset, agent-preset/selected, model/selection,
 *   agent/inbox/spliced.
 * - Live-only: agent.message.delta, agent.reasoning.delta,
 *   tool.arguments.delta, agent.status.changed, driver.raw.
 * - Host tool calls: never write tool/call or tool/result directly;
 *   call ctx.tools.execute({ calls, signal, agent, log: { turn, step } }).
 * - Native tool calls: origin:'native'; write canonical events (live) and
 *   optionally Dock plugin records; never fabricate tool/call.
 * - Extension records: `plugin:${string}` + ignorable:true only, via Dock
 *   (appendPluginRecord), and only if DSH 0.3 allows published plugins to
 *   use it; otherwise degrade to live projection without persistence.
 * - Never mutate KNOWN_SESSION_EVENT_TYPES.
 */
export type CanonicalEventName = CanonicalEventType
