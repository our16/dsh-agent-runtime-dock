/**
 * Plan C — capture the official `@deepseek-ai/dsh-agent-loop` factory without
 * registering it on the host `ctx.agents` registry.
 *
 * Mechanism (verified against DSH 0.4.0-rc.1 source):
 *   1. Build a plain `facade` object that delegates the public AgentRegistry
 *      surface to the host registry captured from the Dock plugin context,
 *      except `setFactory`, which captures the factory instead of forwarding.
 *   2. Create `loopCtx = ctx.isolate('agentLoop').extend({ agents: facade })`.
 *      `extend` defines the `agents` own property on the child context, so the
 *      AgentLoop plugin reading `ctx.agents` receives the facade; Cordis
 *      injection checks read `reflect.store` and are unaffected. `isolate`
 *      keeps the `agentLoop` service out of the root scope.
 *   3. Mount `AgentLoop` in that child context and await the fiber. Its
 *      `[Service.init]` calls `ctx.agents.setFactory(this.factory)` inside a
 *      Cordis effect; the facade captures the factory and returns a disposer
 *      that forgets it, so the AgentLoop's own teardown releases the capture.
 *   4. The Dock then registers its single factory on the host registry.
 *
 * This module imports no DSH package; the AgentLoop class is supplied by the
 * caller so the same code runs inside a real DSH profile and in experiments.
 */

/** Public AgentRegistry methods the facade delegates to the host registry. */
export const DELEGATED_AGENTS_METHODS = Object.freeze([
  'turnBoundaryOf',
  'currentInitiator',
  'requireInitiator',
  'withInitiator',
  'withoutInitiator',
  'create',
  'resume',
  'createFromData',
  'enter',
  'announce',
  'get',
  'list',
])

/**
 * DSH 0.4 replaced the three factory methods with a single
 * `start(ownerCtx, request: AgentStartRequest)`.
 */
const FACTORY_METHODS = Object.freeze(['start'])

/**
 * Numeric values of Cordis' `FiberState` const enum (0.4.0-rc.1 / cordis 4.3.0):
 * PENDING=0, LOADING=1, ACTIVE=2, FAILED=3, DISPOSED=4, UNLOADING=5.
 * Experiments assert against these; production code only compares ACTIVE.
 */
export const FIBER_STATE = Object.freeze({
  PENDING: 0,
  LOADING: 1,
  ACTIVE: 2,
  FAILED: 3,
  DISPOSED: 4,
  UNLOADING: 5,
})

export class FactoryCaptureError extends Error {
  constructor(message, options = {}) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause })
    this.name = 'FactoryCaptureError'
    this.code = options.code ?? 'FACTORY_CAPTURE_FAILED'
  }
}

function assertHostAgents(hostAgents) {
  if (hostAgents === null || (typeof hostAgents !== 'object' && typeof hostAgents !== 'function')) {
    throw new FactoryCaptureError('host agents registry is not available', { code: 'FACTORY_CAPTURE_INVALID_HOST' })
  }
  for (const method of DELEGATED_AGENTS_METHODS) {
    if (typeof hostAgents[method] !== 'function') {
      throw new FactoryCaptureError(`host agents registry does not expose ${method}()`, {
        code: 'FACTORY_CAPTURE_INVALID_HOST',
      })
    }
  }
  if (typeof hostAgents.setFactory !== 'function') {
    throw new FactoryCaptureError('host agents registry does not expose setFactory()', {
      code: 'FACTORY_CAPTURE_INVALID_HOST',
    })
  }
}

/**
 * Build the `agents` facade installed on the isolated AgentLoop context.
 *
 * @param {object} hostAgents the real `ctx.agents` registry, read through the
 *   Dock plugin context so Cordis supplies the proper service tracing.
 * @param {{ onCapture?: (factory: object) => void, onRelease?: (factory: object) => void }} [hooks]
 */
export function createAgentsFacade(hostAgents, hooks = {}) {
  assertHostAgents(hostAgents)

  const calls = []
  const facade = Object.create(null)
  let captured
  let captureCount = 0
  let releaseCount = 0

  for (const method of DELEGATED_AGENTS_METHODS) {
    facade[method] = function delegatedAgentsMethod(...args) {
      calls.push({ method, at: Date.now() })
      return hostAgents[method](...args)
    }
  }

  facade.setFactory = function captureSetFactory(factory) {
    calls.push({ method: 'setFactory', at: Date.now() })
    captureCount += 1
    if (factory === null || (typeof factory !== 'object' && typeof factory !== 'function')) {
      throw new FactoryCaptureError('AgentLoop passed a non-object factory to setFactory()', {
        code: 'FACTORY_CAPTURE_INVALID_FACTORY',
      })
    }
    for (const method of FACTORY_METHODS) {
      if (typeof factory[method] !== 'function') {
        throw new FactoryCaptureError(`AgentLoop factory does not implement ${method}()`, {
          code: 'FACTORY_CAPTURE_INVALID_FACTORY',
        })
      }
    }
    if (captured !== undefined) {
      throw new FactoryCaptureError('AgentLoop attempted to register a second factory through the capture facade', {
        code: 'FACTORY_CAPTURE_DUPLICATE',
      })
    }
    captured = factory
    hooks.onCapture?.(factory)
    let released = false
    // Cordis adopts this disposer inside `agentLoop.setFactory()`; the
    // AgentLoop teardown order invokes it before the ownership drain.
    return function releaseCapturedFactory() {
      if (released) return
      released = true
      releaseCount += 1
      if (captured === factory) captured = undefined
      hooks.onRelease?.(factory)
    }
  }

  return {
    facade,
    calls,
    methods: Object.freeze([...DELEGATED_AGENTS_METHODS, 'setFactory']),
    get captured() {
      return captured
    },
    get captureCount() {
      return captureCount
    },
    get releaseCount() {
      return releaseCount
    },
  }
}

/**
 * Mount the official AgentLoop under an isolated context and capture the
 * factory it registers through the facade.
 *
 * The returned handle owns no host registry slot: the caller decides whether
 * and when to call `ctx.agents.setFactory(dockFactory)`. The child fiber is
 * owned by `ctx` (Cordis disposes it with the parent fiber); `disposeLoop()`
 * lets a caller unload it explicitly.
 *
 * @param {import('@deepseek-ai/cordis').Context} ctx Dock plugin context.
 * @param {Function} AgentLoop official `AgentLoop` class (or plugin).
 * @param {{ loopConfig?: object, onEvent?: (name: string, detail?: object) => void }} [options]
 */
export async function captureAgentLoopFactory(ctx, AgentLoop, options = {}) {
  if (AgentLoop === null || (typeof AgentLoop !== 'function' && typeof AgentLoop !== 'object')) {
    throw new FactoryCaptureError('AgentLoop plugin class is required', { code: 'FACTORY_CAPTURE_INVALID_PLUGIN' })
  }
  if (ctx === null || typeof ctx !== 'object' || typeof ctx.isolate !== 'function' || typeof ctx.plugin !== 'function') {
    throw new FactoryCaptureError('a Cordis context is required to capture the AgentLoop factory', {
      code: 'FACTORY_CAPTURE_INVALID_HOST',
    })
  }
  const hostAgents = ctx.agents
  const events = []
  const emit = (name, detail = {}) => {
    const entry = { t: Date.now(), name, ...detail }
    events.push(entry)
    options.onEvent?.(name, detail)
  }
  const controller = createAgentsFacade(hostAgents, {
    onCapture: (factory) => emit('facade.setFactory', { factory }),
    onRelease: (factory) => emit('facade.setFactory.release', { factory }),
  })

  const loopCtx = ctx.isolate('agentLoop').extend({ agents: controller.facade })
  const loopConfig = options.loopConfig ?? { maxParallelToolCalls: 1 }
  const loopFiber = loopCtx.plugin(AgentLoop, loopConfig)
  emit('loopFiber.created')

  try {
    await loopFiber
  } catch (error) {
    emit('loopFiber.failed', { state: loopFiber.state })
    throw new FactoryCaptureError('AgentLoop failed to start while capturing its factory', {
      code: 'FACTORY_CAPTURE_LOOP_FAILED',
      cause: error,
    })
  }
  if (loopFiber.state === FIBER_STATE.FAILED || loopFiber.state === FIBER_STATE.DISPOSED) {
    // Cordis settles `await fiber` for a failed plugin in some paths instead of
    // rejecting; never treat a failed loop as captured.
    emit('loopFiber.failed', { state: loopFiber.state })
    await loopFiber.dispose().catch(() => {})
    throw new FactoryCaptureError('AgentLoop failed to start while capturing its factory', {
      code: 'FACTORY_CAPTURE_LOOP_FAILED',
    })
  }
  emit('loopFiber.active', { state: loopFiber.state })

  if (controller.captured === undefined) {
    // A future AgentLoop that registers its factory some other way must fail
    // loudly instead of leaving a half-mounted loop behind.
    await loopFiber.dispose().catch(() => {})
    writeCaptureEvent(events, 'loopFiber.disposed', { reason: 'no factory captured' })
    throw new FactoryCaptureError('AgentLoop started but did not register a factory through the isolated agents facade', {
      code: 'FACTORY_CAPTURE_MISSING',
    })
  }

  return {
    factory: controller.captured,
    facade: controller.facade,
    controller,
    loopFiber,
    loopCtx,
    events,
    get isCaptured() {
      return controller.captured !== undefined
    },
    async disposeLoop() {
      await loopFiber.dispose()
    },
  }
}

export function writeCaptureEvent(events, name, detail = {}) {
  events.push({ t: Date.now(), name, ...detail })
}
