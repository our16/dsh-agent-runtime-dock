/**
 * Extractable "Subagent chooses an Agent Core" integration.
 *
 * Registers one official SubagentProvider per enabled Core profile and, when
 * available, one thin selector tool (`subagent_core`). It intentionally knows
 * nothing about ACP: callers inject the Core adapter and official services.
 *
 * A returned controller can toggle a Core at runtime (the Dock settings
 * switch): switching a Core off unregisters its Provider and rebuilds the
 * selector tool so it no longer appears in the model-facing enum/description.
 */

import { createCoreSubagentProvider } from './provider.mjs'
import { createCoreSelectorTool } from './selector.mjs'

function invokeDisposer(value) {
  if (typeof value !== 'function') return
  try { value() } catch { /* effect cleanup is best effort */ }
}

/**
 * @param {{
 *   entries: Array<{ coreId: string, profile: object, adapter?: object }>,
 *   adapterFor?: (entry: object) => object,
 *   subagents: object,
 *   tools?: { register: (definition: object) => () => void },
 *   defineTool?: (options: object) => object,
 *   resolveParentCore: (agent: object) => string | undefined,
 *   toolName?: string,
 *   effectFor: (callback: () => unknown, label: string) => unknown,
 *   onError?: (error: unknown, context: object) => void,
 *   enabledFor?: (entry: object) => boolean,
 * }} options
 */
export function attachSubagentCoreSelection(options) {
  const {
    entries,
    adapterFor,
    subagents,
    tools,
    defineTool,
    resolveParentCore,
    toolName,
    effectFor,
  } = options ?? {}
  if (!Array.isArray(entries)) throw new TypeError('attachSubagentCoreSelection requires entries[]')
  if (subagents === undefined || typeof subagents.registerProvider !== 'function') {
    throw new TypeError('attachSubagentCoreSelection requires the official ctx.subagents service')
  }
  if (typeof effectFor !== 'function') throw new TypeError('attachSubagentCoreSelection requires effectFor(callback, label)')
  if (typeof resolveParentCore !== 'function') throw new TypeError('attachSubagentCoreSelection requires resolveParentCore')

  const report = { providers: [], selector: false, skipped: [], errors: [] }
  const active = new Map()
  const enabledOverrides = new Map()
  let selectorDisposer
  let disposed = false

  const isDesired = (entry) => {
    if (entry?.profile?.enabled !== true) return false
    if (enabledOverrides.has(entry.coreId)) return enabledOverrides.get(entry.coreId) !== false
    return typeof options.enabledFor === 'function' ? options.enabledFor(entry) !== false : true
  }

  const disposeProvider = (coreId) => {
    const record = active.get(coreId)
    if (record === undefined) return
    active.delete(coreId)
    invokeDisposer(record.disposer)
  }

  const disposeSelector = () => {
    const current = selectorDisposer
    selectorDisposer = undefined
    invokeDisposer(current)
  }

  const registerProvider = (entry) => {
    const profile = entry.profile
    let adapter = entry.adapter
    if (adapter === undefined && typeof adapterFor === 'function') {
      try { adapter = adapterFor(entry) } catch (error) {
        report.errors.push({ coreId: profile.coreId, stage: 'adapter', error })
        options.onError?.(error, { stage: 'adapter', coreId: profile.coreId })
        return
      }
    }
    if (adapter === undefined) {
      report.errors.push({ coreId: profile.coreId, stage: 'adapter', error: new Error('no adapter') })
      return
    }
    let provider
    try {
      provider = createCoreSubagentProvider({ profile, adapter, resolveParentCore })
    } catch (error) {
      report.errors.push({ coreId: profile.coreId, stage: 'provider', error })
      options.onError?.(error, { stage: 'provider', coreId: profile.coreId })
      return
    }
    try {
      const disposer = effectFor(() => subagents.registerProvider(provider), `coreSubagentProvider(${profile.provider})`)
      active.set(profile.coreId, { entry, profile, provider, disposer })
    } catch (error) {
      report.errors.push({ coreId: profile.coreId, stage: 'register', error })
      options.onError?.(error, { stage: 'register', coreId: profile.coreId })
    }
  }

  const rebuildSelector = (desiredProfiles) => {
    disposeSelector()
    report.selector = false
    if (tools === undefined || typeof tools.register !== 'function' || typeof defineTool !== 'function') return
    const definition = createCoreSelectorTool({
      profiles: desiredProfiles,
      subagents,
      defineTool,
      resolveParentCore,
      ...(toolName === undefined ? {} : { toolName }),
    })
    if (definition === undefined) return
    try {
      selectorDisposer = effectFor(() => tools.register(definition), 'coreSubagentSelector')
      report.selector = true
    } catch (error) {
      report.errors.push({ stage: 'selector-register', error })
      options.onError?.(error, { stage: 'selector-register' })
    }
  }

  const refresh = () => {
    if (disposed) return report
    report.providers = []
    report.skipped = []
    report.errors = []

    const desiredEntries = entries.filter((entry) => entry?.profile?.enabled === true && isDesired(entry))
    const desiredIds = new Set(desiredEntries.map((entry) => entry.coreId))
    for (const coreId of [...active.keys()]) {
      if (!desiredIds.has(coreId)) disposeProvider(coreId)
    }

    const selectorProfiles = []
    for (const entry of entries) {
      const profile = entry?.profile
      if (profile?.enabled !== true) {
        if (profile !== undefined) report.skipped.push({ coreId: profile.coreId, reason: 'disabled' })
        continue
      }
      if (!isDesired(entry)) {
        report.skipped.push({ coreId: profile.coreId, reason: 'subagent_disabled' })
        continue
      }
      const own = active.get(profile.coreId)
      if (own === undefined) {
        if (typeof subagents.getProvider === 'function' && subagents.getProvider(profile.provider) !== undefined) {
          report.skipped.push({ coreId: profile.coreId, reason: 'provider_exists' })
          selectorProfiles.push(profile)
          continue
        }
        registerProvider(entry)
      }
      if (active.has(profile.coreId)) {
        report.providers.push(profile.provider)
        selectorProfiles.push(profile)
      } else if (typeof subagents.getProvider === 'function' && subagents.getProvider(profile.provider) !== undefined) {
        // A provider already existed before this registration; keep it selectable.
        selectorProfiles.push(profile)
      }
    }
    rebuildSelector(selectorProfiles)
    return report
  }

  refresh()

  report.setEnabled = (coreId, enabled) => {
    if (typeof coreId !== 'string' || coreId.length === 0) throw new TypeError('setEnabled requires coreId')
    enabledOverrides.set(coreId, enabled !== false)
    return refresh()
  }
  report.isEnabled = (coreId) => {
    const entry = entries.find((item) => item?.coreId === coreId)
    if (entry === undefined) return false
    return entry.profile?.enabled === true && isDesired(entry)
  }
  report.supportedCoreIds = () => entries.filter((entry) => entry?.profile?.enabled === true).map((entry) => entry.coreId)
  report.dispose = () => {
    if (disposed) return
    disposed = true
    disposeSelector()
    for (const coreId of [...active.keys()]) disposeProvider(coreId)
  }
  return report
}
