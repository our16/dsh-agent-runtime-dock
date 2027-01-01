/**
 * dsh-agent-runtime-dock — public entry.
 *
 * The module stays importable by plain Node without the DSH packages: plugin
 * code (which imports DSH's AgentLoop and session-store) lives in
 * `src/plugin.mjs` and is loaded only when Cordis calls `apply()`.
 *
 * Cordis plugin metadata is exported from here so the package root can be the
 * loader-visible plugin entry (`name` / `inject` / `apply`).
 */

import { assertDshHostCompatible } from './dsh-compat.mjs'
import { installBootFactory } from './boot-factory.mjs'

export { AgentRuntimeDock, createAgentRuntimeDock } from './dock.mjs'
export { DriverRegistry } from './registry.mjs'
export {
  StandardAgentDriver,
  StandardDriverRuntime,
  STANDARD_DRIVER_METHODS,
  isStandardAgentDriver,
} from './drivers/standard-driver.mjs'
export * from './protocol.mjs'
export * from './errors.mjs'
export * from './link.mjs'
export {
  DSH_COMPAT_RANGE,
  DSH_CORE_PACKAGE,
  DshHostVersionError,
  assertDshHostCompatible,
  inspectDshCompatibility,
  resolveHostDshVersion,
} from './dsh-compat.mjs'
export {
  captureAgentLoopFactory,
  createAgentsFacade,
  DELEGATED_AGENTS_METHODS,
  FactoryCaptureError,
  FIBER_STATE,
  writeCaptureEvent,
} from './capture.mjs'

/** Cordis plugin name. */
export const name = 'agent-runtime-dock'

/**
 * Services the Dock itself and the isolated official AgentLoop require.
 * Waiting for all of them keeps the capture deterministic in a real profile.
 */
export const inject = Object.freeze([
  'agents',
  'sessions',
  'llm',
  'tools',
  'systemPrompt',
  'sessionProjections',
  'sessionData',
  'approval',
])

/**
 * Cordis plugin entry. The real implementation is dynamically imported so a
 * bare `import ... from 'dsh-agent-runtime-dock'` never pulls in DSH packages.
 */
export async function apply(ctx, config = {}) {
  // Strong host-version gate: refuse to even load the DSH-dependent plugin
  // module when the running host is outside the supported range.
  assertDshHostCompatible()
  // Install the factory synchronously before the dynamic import so DSH
  // session auto-resume waits for the Dock instead of seeing an empty slot.
  const boot = installBootFactory(ctx)
  try {
    const plugin = await import('./plugin.mjs')
    return await plugin.apply(ctx, config, { boot })
  } catch (error) {
    boot.dockReady.reject(error)
    throw error
  }
}
