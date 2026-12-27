/**
 * Native Driver (M1): an ordinary Dock driver that delegates the official DSH
 * AgentLoop factory captured by `src/capture.mjs`.
 *
 * Nothing in the Dock core knows this driver is special: it registers like any
 * other driver, returns the same handle shape (`agent`, `runtime`, `dispose`,
 * `link`), and all selection/link persistence happens in `AgentRuntimeDock`.
 */

import { DriverCapabilityUnsupportedError } from './errors.mjs'
import { importDshPackage } from './dsh-packages.mjs'
import { DSH_TESTED_VERSIONS } from './version-support.mjs'

const { createUserMessage } = await importDshPackage('dsh-llm')

export const NATIVE_DRIVER_ID = 'native'
export const NATIVE_RUNTIME_KIND = 'dsh-native'

function toUserMessage(input) {
  if (input !== null && typeof input === 'object' && input.role === 'user' && Array.isArray(input.content)) {
    return input
  }
  if (typeof input === 'string') {
    return createUserMessage({ content: [{ type: 'text', text: input }], source: { kind: 'user' } })
  }
  if (input !== null && typeof input === 'object') {
    if (input.message !== undefined) return toUserMessage(input.message)
    if (typeof input.text === 'string') {
      return createUserMessage({ content: [{ type: 'text', text: input.text }], source: { kind: 'user' } })
    }
    if (Array.isArray(input.content)) {
      return createUserMessage({ content: input.content, source: input.source ?? { kind: 'user' } })
    }
  }
  throw new TypeError('Native Driver input must be a UserMessage, a string, or an object with text/content')
}

function toCancelCause(reason) {
  if (typeof reason === 'string') {
    if (reason === 'user' || reason === 'parent' || reason === 'disposed') return { kind: reason }
    if (reason === 'hook') return { kind: 'hook', reason: 'cancelled' }
    return { kind: 'user' }
  }
  if (reason !== null && typeof reason === 'object') {
    if (reason.kind === 'user' || reason.kind === 'parent' || reason.kind === 'disposed') return { kind: reason.kind }
    if (reason.kind === 'hook') return { kind: 'hook', reason: String(reason.reason ?? 'cancelled') }
  }
  return { kind: 'user' }
}

class NativeSessionRuntime {
  constructor(officialHandle, { driverId, runtimeKind }) {
    this.officialHandle = officialHandle
    this.driverId = driverId
    this.runtimeKind = runtimeKind
    this.disposePromise = undefined
  }

  get agent() {
    return this.officialHandle.agent
  }

  _ensureLive() {
    if (this.disposePromise !== undefined) {
      throw new DriverCapabilityUnsupportedError('The native session has already been disposed', {
        details: { driverId: this.driverId, sessionId: this.agent.id },
      })
    }
  }

  /** Drive one full native turn and resolve after the agent is idle. */
  async send(input) {
    this._ensureLive()
    this.agent.followup(toUserMessage(input))
    await this.agent.whenIdle()
  }

  /** Submit steering for the next step boundary. */
  async steer(input) {
    this._ensureLive()
    this.agent.steer(toUserMessage(input))
  }

  /** Queue context for the next pre-step without waking an idle agent. */
  async inject(input) {
    this._ensureLive()
    this.agent.inject(toUserMessage(input))
  }

  /** Abort the active turn and wait until the loop converges to idle. */
  async interrupt(reason = 'user') {
    this._ensureLive()
    const cause = toCancelCause(reason)
    const keepInbox = reason !== null && typeof reason === 'object' ? Boolean(reason.keepInbox) : false
    this.agent.cancel(cause, { keepInbox })
    await this.agent.whenIdle()
  }

  async snapshot() {
    const agent = this.agent
    const events = agent.session.snapshotEvents()
    const lastTurnEnd = [...events].reverse().find((event) => event.type === 'turn/end')
    return {
      sessionId: agent.id,
      status: agent.status,
      seq: agent.session.seq,
      lastTurn: lastTurnEnd?.data?.turn ?? 0,
      lastTurnReason: lastTurnEnd?.data?.reason,
    }
  }

  dispose() {
    this.disposePromise ??= Promise.resolve().then(() => this.officialHandle.dispose())
    return this.disposePromise
  }
}

function nativeCapabilities() {
  return {
    session: {
      create: true,
      resume: true,
      createFromData: true,
      importNative: false,
      forkNative: 'seed',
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
      parallelCalls: true,
      additionalContexts: true,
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
    },
    models: {
      selection: true,
      dynamicDirectory: true,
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
      plugins: true,
      hooks: true,
      mcpServers: true,
      redaction: true,
      uiActivityProjection: true,
    },
    interaction: { steerModes: 'cross-turn', questionModes: 'blocking' },
    transcript: { alignment: 'aligned', independentRebuild: true },
    extension: { hostToolBridge: 'full', hooks: 'full', mcpServers: 'full', plugins: 'full' },
  }
}

/** Copy the optional AgentStartOptions fields without inventing absent ones. */
function startOptionsOf(options) {
  const out = {}
  if (options.agentOptions !== undefined) out.agentOptions = options.agentOptions
  if (options.setup !== undefined) out.setup = options.setup
  if (options.signal !== undefined) out.signal = options.signal
  return out
}

/**
 * @param {{
 *   factory: { start: Function },
 *   driverId?: string,
 *   runtimeKind?: string,
 *   version?: string,
 *   maxParallelToolCalls?: number,
 * }} options
 */
export function createNativeDriver(options = {}) {
  const factory = options.factory
  if (
    factory === null ||
    typeof factory !== 'object' ||
    typeof factory.start !== 'function'
  ) {
    throw new TypeError('createNativeDriver() requires the captured official AgentLoop factory')
  }
  const driverId = options.driverId ?? NATIVE_DRIVER_ID
  const runtimeKind = options.runtimeKind ?? NATIVE_RUNTIME_KIND
  const active = new Set()

  const wrap = (officialHandle) => {
    const runtime = new NativeSessionRuntime(officialHandle, { driverId, runtimeKind })
    const record = { officialHandle, runtime }
    active.add(record)
    const agent = officialHandle.agent
    const dispose = async () => {
      try {
        await runtime.dispose()
      } finally {
        active.delete(record)
      }
    }
    const link = {
      runtimeKind,
      nativeSessionId: agent.id,
      ...(agent.session?.header?.cwd === undefined ? {} : { nativeCwd: agent.session.header.cwd }),
    }
    return {
      agent,
      runtime,
      link,
      dispose,
      originalHandle: officialHandle,
    }
  }

  const driver = {
    manifest: {
      id: driverId,
      displayName: 'DSH Native Loop',
      version: options.version ?? '0.1.0',
      contractVersion: '^0.1.0',
      // Capabilities mirror the official loop, but the compatibility level is
      // deliberately held at L1 until the L2/L3 conformance suites are run.
      compatLevel: 'L1',
      capabilities: nativeCapabilities(),
      runtime: {
        kind: runtimeKind,
        minVersion: DSH_TESTED_VERSIONS[0],
        testedVersions: [...DSH_TESTED_VERSIONS],
      },
      permissions: [
        'session.read',
        'session.appendKnown',
        'session.pluginRecord',
        'tools.list',
        'tools.execute',
        'approval.request',
        'userQuestions.ask',
        'attachments.read',
        'models.read',
        'workspace.attach',
        'sessionTitle.write',
      ],
    },

    async createAgent(ownerCtx, createOptions = {}) {
      const officialHandle = await factory.start(ownerCtx, {
        kind: 'create',
        sessionId: createOptions.sessionId,
        ...(createOptions.meta === undefined ? {} : { meta: createOptions.meta }),
        ...startOptionsOf(createOptions),
      })
      return wrap(officialHandle)
    },

    async resume(ownerCtx, resumeOptions = {}) {
      const officialHandle = await factory.start(ownerCtx, {
        kind: 'resume',
        sessionId: resumeOptions.resumeSessionId,
        ...startOptionsOf(resumeOptions),
      })
      return wrap(officialHandle)
    },

    async createFromData(ownerCtx, data, fromDataOptions = {}) {
      if (fromDataOptions.mode === 'restore') {
        throw new DriverCapabilityUnsupportedError(
          'DSH 0.4 restores persisted sessions through the AgentRegistry resume path; createFromData accepts mode "create" only',
          { details: { driverId, mode: fromDataOptions.mode } },
        )
      }
      if (fromDataOptions.mode !== undefined && fromDataOptions.mode !== 'create') {
        throw new TypeError('createFromData() options.mode must be "create"')
      }
      const officialHandle = await factory.start(ownerCtx, {
        kind: 'data',
        data,
        ...startOptionsOf(fromDataOptions),
      })
      return wrap(officialHandle)
    },

    async dispose() {
      const records = [...active]
      await Promise.allSettled(records.map((record) => record.runtime.dispose()))
      active.clear()
    },

    /** Diagnostics used by tests; not part of the Driver contract. */
    inspect() {
      return { activeSessions: active.size, driverId, runtimeKind }
    },
  }
  return driver
}
