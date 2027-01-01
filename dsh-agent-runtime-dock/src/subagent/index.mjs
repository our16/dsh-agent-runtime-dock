/** Official DSH Subagent Core selection integration. */
export { createCoreSubagentProvider, isSubagentParentAllowed, normalizeSubagentResult, SUBAGENT_CAPABILITIES } from './provider.mjs'
export { createCoreSelectorTool, selectorProfiles, selectorDescription, resolveCoreSelection } from './selector.mjs'
export { normalizeSubagentProfile, normalizeSubagentProfiles } from './profile.mjs'
export { attachSubagentCoreSelection } from './registration.mjs'
export { SubagentCoreError, SUBAGENT_CORE_ERROR_CODES, subagentError, isSubagentCoreError } from './errors.mjs'
