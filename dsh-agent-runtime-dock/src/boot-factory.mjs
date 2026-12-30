/**
 * Boot-time AgentFactory installed before the DSH-dependent plugin module is
 * loaded. DSH session auto-resume can call ctx.agents.resume while the Dock is
 * still loading/capturing the official AgentLoop; this factory makes those
 * calls wait for the initialized Dock instead of failing with NO_FACTORY.
 */

export function installBootFactory(ctx) {
  if (ctx?.agents === undefined || typeof ctx.agents.setFactory !== 'function') {
    throw new TypeError('installBootFactory requires ctx.agents.setFactory()')
  }
  const dockReady = Promise.withResolvers()
  // A failed startup must reject waiters, but an unobserved rejection must not
  // crash the host before the plugin fiber reports the real error.
  dockReady.promise.catch(() => {})
  const bootFactory = {
    async start(ownerCtx, request) {
      const ready = await dockReady.promise
      return ready.start(ownerCtx, request)
    },
  }
  const release = ctx.agents.setFactory(bootFactory)
  return { dockReady, bootFactory, release }
}
