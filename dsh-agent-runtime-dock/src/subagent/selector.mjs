/**
 * Thin model-facing Core selector for the official DSH Subagent seam.
 *
 * This is not a subagent runtime and not an automatic router. The model picks
 * an explicit core from an enum; this tool validates the profile and calls the
 * official ctx.subagents.startActivation(). The official manager owns the
 * activation, capacity, depth, completion notice and result delivery.
 */

import { SUBAGENT_CORE_ERROR_CODES, subagentError } from './errors.mjs'
import { isSubagentParentAllowed } from './provider.mjs'

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

export function selectorProfiles(profiles, availableProvider) {
  return (Array.isArray(profiles) ? profiles : []).filter((profile) => (
    profile?.enabled === true
    && profile.selectorVisible !== false
    && (typeof availableProvider !== 'function' || availableProvider(profile.provider) === true)
  ))
}

export function selectorDescription(profiles) {
  const lines = profiles.map((profile) => {
    const out = [`- ${profile.coreId} (${profile.displayName ?? profile.coreId}): ${profile.description}`]
    if (Array.isArray(profile.whenToUse) && profile.whenToUse.length > 0) {
      out.push(`  Recommended when: ${profile.whenToUse.join('; ')}`)
    }
    if (Array.isArray(profile.avoidWhen) && profile.avoidWhen.length > 0) {
      out.push(`  Avoid when: ${profile.avoidWhen.join('; ')}`)
    }
    return out.join('\n')
  })
  return 'Delegate a task to one registered Agent Core. Pick the core whose "Recommended when" matches the task; do not use a core outside this list unless the user explicitly requested it.\n'
    + lines.join('\n')
    + '\nThe chosen core runs the task once; this tool returns immediately and the official subagent runtime delivers the completion notice.'
}

export function resolveCoreSelection(args, profiles, parentCore) {
  if (!isPlainObject(args)) throw new TypeError('subagent_core arguments must be an object')
  const profile = (Array.isArray(profiles) ? profiles : []).find((entry) => entry.coreId === args.core)
  if (profile === undefined) {
    throw subagentError(SUBAGENT_CORE_ERROR_CODES.NOT_ALLOWED, `Subagent core "${String(args.core)}" is not available`, {
      details: { core: args.core },
    })
  }
  if (!isSubagentParentAllowed(profile, parentCore)) {
    throw subagentError(
      SUBAGENT_CORE_ERROR_CODES.NOT_ALLOWED,
      `Subagent core "${profile.coreId}" is not allowed for parent core "${String(parentCore ?? 'unknown')}"`,
      { details: { coreId: profile.coreId, parentCore } },
    )
  }
  return profile
}

/**
 * @param {{
 *   profiles: object[],
 *   subagents: object,
 *   defineTool: (options: object) => object,
 *   resolveParentCore: (agent: object) => string | undefined,
 *   toolName?: string,
 * }} options
 * @returns {object|undefined} official ToolDefinition, or undefined when no selectable Core exists
 */
export function createCoreSelectorTool(options) {
  const {
    profiles: inputProfiles,
    subagents,
    defineTool,
    resolveParentCore,
  } = options
  if (typeof defineTool !== 'function') throw new TypeError('createCoreSelectorTool requires defineTool')
  if (subagents === undefined || typeof subagents.startActivation !== 'function') {
    throw new TypeError('createCoreSelectorTool requires the official ctx.subagents service')
  }
  const profiles = selectorProfiles(inputProfiles, (name) => (
    typeof subagents.getProvider === 'function' ? subagents.getProvider(name) !== undefined : true
  ))
  if (profiles.length === 0) return undefined
  const toolName = options.toolName ?? 'subagent_core'
  const cores = profiles.map((profile) => profile.coreId)
  return defineTool({
    name: toolName,
    host: 'independent',
    description: selectorDescription(profiles),
    parameters: {
      description: {
        type: 'string',
        required: true,
        description: 'A short (3-5 word) description of the delegated task, for display.',
      },
      prompt: {
        type: 'string',
        required: true,
        description: 'The complete task for the selected core. It does not see the parent conversation.',
      },
      core: {
        type: 'string',
        required: true,
        enum: cores,
        description: 'The Agent Core to run the task. Pick the core whose Recommended when / Avoid when guidance matches the task.',
      },
      name: {
        type: 'string',
        description: 'Optional short name for the subagent, unique among the caller children. Omit to use the runtime default.',
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          kind: { type: 'string', required: true, const: 'activation' },
          name: { type: 'string', required: true },
        },
      },
      render: (_args, value) => [{ type: 'text', text: `started subagent ${value.name}` }],
      presentationMeta: (_args, value) => ({ kind: value.kind, name: value.name }),
    },
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      const parent = exec?.agent
      if (parent === undefined || parent === null) {
        throw subagentError(SUBAGENT_CORE_ERROR_CODES.NOT_ALLOWED, 'subagent_core requires a calling agent')
      }
      const parentCore = resolveParentCore(parent)
      const profile = resolveCoreSelection(args, profiles, parentCore)
      if (typeof subagents.getProvider === 'function' && subagents.getProvider(profile.provider) === undefined) {
        throw subagentError(
          SUBAGENT_CORE_ERROR_CODES.NOT_ALLOWED,
          `Subagent provider "${profile.provider}" is not registered`,
          { details: { coreId: profile.coreId, provider: profile.provider } },
        )
      }
      const started = await subagents.startActivation({
        provider: profile.provider,
        label: args.description,
        ...(args.name === undefined ? {} : { name: args.name }),
        prompt: [{ type: 'text', text: args.prompt }],
        parent,
        signal: exec.signal,
        delivery: 'parent',
      })
      return { kind: 'activation', name: started.name }
    },
  })
}
