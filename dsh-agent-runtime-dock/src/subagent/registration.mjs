/**
 * Extractable "Subagent chooses an Agent Core" integration.
 *
 * Registers one official SubagentProvider per enabled Core profile and, when
 * available, one thin selector tool (`subagent_core`). It intentionally knows
 * nothing about ACP: callers inject the Core adapter and official services.
 */

import { createCoreSubagentProvider } from './provider.mjs'
import { createCoreSelectorTool } from './selector.mjs'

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
  const registeredProfiles = []

  for (const entry of entries) {
    const profile = entry?.profile
    if (profile?.enabled !== true) {
      if (profile !== undefined) report.skipped.push({ coreId: profile.coreId, reason: 'disabled' })
      continue
    }
    registeredProfiles.push(profile)
    if (typeof subagents.getProvider === 'function' && subagents.getProvider(profile.provider) !== undefined) {
      report.skipped.push({ coreId: profile.coreId, reason: 'provider_exists' })
      continue
    }
    let adapter = entry.adapter
    if (adapter === undefined && typeof adapterFor === 'function') {
      try { adapter = adapterFor(entry) } catch (error) {
        report.errors.push({ coreId: profile.coreId, stage: 'adapter', error })
        options.onError?.(error, { stage: 'adapter', coreId: profile.coreId })
        continue
      }
    }
    if (adapter === undefined) {
      report.errors.push({ coreId: profile.coreId, stage: 'adapter', error: new Error('no adapter') })
      continue
    }
    let provider
    try {
      provider = createCoreSubagentProvider({ profile, adapter, resolveParentCore })
    } catch (error) {
      report.errors.push({ coreId: profile.coreId, stage: 'provider', error })
      options.onError?.(error, { stage: 'provider', coreId: profile.coreId })
      continue
    }
    try {
      effectFor(() => subagents.registerProvider(provider), `coreSubagentProvider(${profile.provider})`)
      report.providers.push(profile.provider)
    } catch (error) {
      report.errors.push({ coreId: profile.coreId, stage: 'register', error })
      options.onError?.(error, { stage: 'register', coreId: profile.coreId })
    }
  }

  if (tools !== undefined && typeof tools.register === 'function' && typeof defineTool === 'function') {
    const definition = createCoreSelectorTool({
      profiles: registeredProfiles,
      subagents,
      defineTool,
      resolveParentCore,
      ...(toolName === undefined ? {} : { toolName }),
    })
    if (definition !== undefined) {
      try {
        effectFor(() => tools.register(definition), 'coreSubagentSelector')
        report.selector = true
      } catch (error) {
        report.errors.push({ stage: 'selector-register', error })
        options.onError?.(error, { stage: 'selector-register' })
      }
    }
  }
  return report
}
