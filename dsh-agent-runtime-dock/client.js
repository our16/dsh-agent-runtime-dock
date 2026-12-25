/**
 * Dock unified Settings content descriptor (Stage D / C6).
 *
 * Extends the existing `dsh-client-ui-settings-agent-loop` entry point by
 * supplying the Dock settings tree and capability status data; it does NOT
 * register a second Dock settings section or a parallel settings slot.
 *
 * Safe to import in Node (for the management console API) and in a browser
 * without any DSH host globals. Only registers a client module when
 * `window.__ModuleLoader__` is present.
 */

export const DOCK_SETTINGS_ENTRY_POINT = '@deepseek-ai/dsh-client-ui-settings-agent-loop'
export const DOCK_SETTINGS_NS = 'agent-loop'

/** Canonical §3.6 unified settings tree. Capability keys are contract flags. */
export const DOCK_SETTINGS_TREE = Object.freeze([
  {
    id: 'general', label: 'General',
    children: [
      { id: 'general.display', label: 'Display', fields: [
        { id: 'general.display.activity', label: 'Activity projection', type: 'boolean' },
      ] },
      { id: 'general.interaction', label: 'Interaction', fields: [
        { id: 'general.interaction.maxParallelToolCalls', label: 'Parallel tool calls', type: 'number', valueKey: 'agentLoop.maxParallelToolCalls' },
      ] },
    ],
  },
  {
    id: 'agent-runtime', label: 'Agent Runtime',
    children: [
      { id: 'agent-runtime.driver', label: 'Driver', capabilities: ['session.create', 'session.resume', 'session.createFromData'], fields: [
        { id: 'defaultDriver', label: 'Default driver', type: 'select', valueKey: 'dock.defaultDriver' },
        { id: 'sessionDrivers', label: 'Session drivers', type: 'json', valueKey: 'dock.sessionDrivers', capabilities: ['session.create', 'session.resume'] },
        { id: 'presetDrivers', label: 'Preset drivers', type: 'json', valueKey: 'dock.presetDrivers', capabilities: ['session.create', 'session.resume'] },
      ] },
      { id: 'agent-runtime.session', label: 'Session', capabilities: ['session.create', 'session.resume', 'session.importNative'], fields: [
        { id: 'session.create', label: 'Create session', type: 'boolean', capability: 'session.create' },
        { id: 'session.resume', label: 'Resume session', type: 'boolean', capability: 'session.resume' },
        { id: 'session.importNative', label: 'Import native session', type: 'boolean', capability: 'session.importNative' },
      ] },
      { id: 'agent-runtime.behavior', label: 'Runtime Behavior', capabilities: ['lifecycle.interrupt', 'lifecycle.steer', 'lifecycle.inject', 'lifecycle.cancelOnDispose'], fields: [
        { id: 'lifecycle.interrupt', label: 'Interrupt', type: 'boolean', capability: 'lifecycle.interrupt' },
        { id: 'lifecycle.steer', label: 'Steer', type: 'boolean', capability: 'lifecycle.steer' },
        { id: 'lifecycle.inject', label: 'Inject', type: 'boolean', capability: 'lifecycle.inject' },
        { id: 'lifecycle.cancelOnDispose', label: 'Cancel on dispose', type: 'boolean', capability: 'lifecycle.cancelOnDispose' },
      ] },
    ],
  },
  {
    id: 'models', label: 'Models',
    children: [
      { id: 'models.providers', label: 'Providers', capability: 'models.dynamicDirectory', fields: [
        { id: 'models.providers.directory', label: 'Dynamic provider directory', type: 'boolean', capability: 'models.dynamicDirectory' },
      ] },
      { id: 'models.models', label: 'Models', capability: 'models.selection', fields: [
        { id: 'agentDefaultModel', label: 'Default model (DSH)', type: 'read-only', valueKey: 'model.modelId', capability: 'models.selection' },
        { id: 'models.selection', label: 'Model selection', type: 'boolean', capability: 'models.selection' },
      ] },
      { id: 'models.effort', label: 'Effort', capability: 'models.effort', fields: [
        { id: 'models.effort.value', label: 'Reasoning effort', type: 'select', capability: 'models.effort' },
      ] },
    ],
  },
  {
    id: 'tools', label: 'Tools',
    children: [
      { id: 'tools.host-tools', label: 'Host Tools', capabilitiesAny: ['tools.hostBridge', 'extension.hostToolBridge'], fields: [
        { id: 'tools.hostBridge', label: 'Host tool bridge', type: 'status', capability: 'tools.hostBridge' },
        { id: 'extension.hostToolBridge', label: 'Extension host tool bridge', type: 'status', capability: 'extension.hostToolBridge' },
        { id: 'tools.parallelCalls', label: 'Parallel calls', type: 'boolean', capability: 'tools.parallelCalls' },
      ] },
      { id: 'tools.permissions', label: 'Permissions', capabilities: ['permissions.approval', 'permissions.callIdCorrelation', 'permissions.policyMapping', 'permissions.userQuestions'], fields: [
        { id: 'permissions.approval', label: 'Approval', type: 'boolean', capability: 'permissions.approval' },
        { id: 'permissions.callIdCorrelation', label: 'Call ID correlation', type: 'boolean', capability: 'permissions.callIdCorrelation' },
        { id: 'permissions.policyMapping', label: 'Policy mapping', type: 'boolean', capability: 'permissions.policyMapping' },
        { id: 'permissions.userQuestions', label: 'User questions', type: 'boolean', capability: 'permissions.userQuestions' },
      ] },
    ],
  },
  {
    id: 'extensions', label: 'Extensions',
    children: [
      { id: 'extensions.hooks', label: 'Hooks', capabilitiesAny: ['extension.hooks', 'native.hooks'], fields: [
        { id: 'extension.hooks', label: 'Hooks status', type: 'status', capability: 'extension.hooks' },
      ] },
      { id: 'extensions.mcp', label: 'MCP Servers', capabilitiesAny: ['extension.mcpServers', 'native.mcpServers'], fields: [
        { id: 'extension.mcpServers', label: 'MCP servers status', type: 'status', capability: 'extension.mcpServers' },
      ] },
      { id: 'extensions.plugins', label: 'Plugins', capabilitiesAny: ['extension.plugins', 'native.plugins'], fields: [
        { id: 'extension.plugins', label: 'Plugins status', type: 'status', capability: 'extension.plugins' },
      ] },
    ],
  },
  {
    id: 'advanced', label: 'Advanced', fields: [
      { id: 'management.enabled', label: 'Runtime enabled', type: 'boolean', valueKey: 'runtime.enabled' },
      { id: 'management.customPath', label: 'CLI custom path', type: 'text', valueKey: 'runtime.customPath' },
      { id: 'management.extraArgs', label: 'Extra launch args', type: 'list', valueKey: 'runtime.extraArgs' },
      { id: 'management.envOverrides', label: 'Environment overrides', type: 'map', valueKey: 'runtime.envOverrides' },
      { id: 'management.timeoutMs', label: 'Launch timeout (ms)', type: 'number', valueKey: 'runtime.timeoutMs' },
      { id: 'management.exitPolicy', label: 'Exit policy', type: 'select', options: ['terminate', 'kill-tree'], valueKey: 'runtime.exitPolicy' },
      { id: 'management.autoDetectUpdates', label: 'Auto detect updates', type: 'boolean', valueKey: 'runtime.autoDetectUpdates' },
    ],
  },
])

const STATUS_RANK = { supported: 0, partial: 1, unsupported: 2 }

function worstStatus(statuses) {
  return statuses.reduce((worst, status) => (STATUS_RANK[status] > STATUS_RANK[worst] ? status : worst), 'supported')
}

/**
 * Project the §3.6 tree against a tri-state Driver Capability Matrix.
 * Unsupported settings carry an explicit capability status and never expose
 * invalid options or editable controls.
 */
export function annotateSettingsTree(matrix, tree = DOCK_SETTINGS_TREE) {
  const drivers = matrix && typeof matrix === 'object' ? matrix : {}
  const driverIds = Object.keys(drivers)
  const capabilityBucket = (key) => {
    if (driverIds.length === 0) return 'unsupported'
    const buckets = driverIds.map((id) => {
      const state = drivers[id] ?? {}
      if ((state.supported ?? []).includes(key)) return 'supported'
      if ((state.partial ?? []).includes(key)) return 'partial'
      return 'unsupported'
    })
    if (buckets.every((bucket) => bucket === 'supported')) return 'supported'
    if (buckets.every((bucket) => bucket === 'unsupported')) return 'unsupported'
    return 'partial'
  }
  const bucketOf = (id, key) => {
    const state = drivers[id] ?? {}
    return (state.supported ?? []).includes(key) ? 'supported' : (state.partial ?? []).includes(key) ? 'partial' : 'unsupported'
  }
  const describe = (keys) => {
    const list = (Array.isArray(keys) ? keys : [keys]).filter((key) => typeof key === 'string' && key.length > 0)
    if (list.length === 0) return null
    const status = worstStatus(list.map(capabilityBucket))
    const byDriver = Object.fromEntries(driverIds.map((id) => [id, worstStatus(list.map((key) => bucketOf(id, key)))]))
    return {
      status,
      capabilities: list,
      drivers: byDriver,
      statusReason: status === 'unsupported'
        ? `Capability ${list.join(', ')} is unsupported by ${driverIds.join(', ') || 'registered drivers'}; no editable options are exposed.`
        : status === 'partial'
          ? `Capability ${list.join(', ')} is only partially supported across ${driverIds.join(', ')}; unsupported options are hidden.`
          : `Capability ${list.join(', ')} is supported by ${driverIds.join(', ')}.`
    }
  }
  // Alternatives: a setting backed by any one of several equivalent capability
  // paths (e.g. extension.hooks or native.hooks) is as strong as the best path.
  const describeAny = (keys) => {
    const list = (Array.isArray(keys) ? keys : [keys]).filter((key) => typeof key === 'string' && key.length > 0)
    if (list.length === 0) return null
    const perKey = list.map((key) => capabilityBucket(key))
    const status = perKey.reduce((best, item) => (STATUS_RANK[item] < STATUS_RANK[best] ? item : best), 'unsupported')
    const byDriver = Object.fromEntries(driverIds.map((id) => {
      const states = list.map((key) => bucketOf(id, key))
      return [id, states.reduce((best, item) => (STATUS_RANK[item] < STATUS_RANK[best] ? item : best), 'unsupported')]
    }))
    return {
      status,
      capabilities: list,
      drivers: byDriver,
      statusReason: status === 'unsupported'
        ? `Capability ${list.join(' / ')} is unsupported by ${driverIds.join(', ') || 'registered drivers'}; no editable options are exposed.`
        : status === 'partial'
          ? `Capability ${list.join(' / ')} is only partially supported across ${driverIds.join(', ')}; unsupported options are hidden.`
          : `Capability ${list.join(' / ')} is supported by ${driverIds.join(', ')}.`
    }
  }
  const walk = (node) => {
    const out = { ...node }
    if (out.fields) out.fields = out.fields.map(walk)
    if (out.children) out.children = out.children.map(walk)
    const own = describe(out.capabilities ?? out.capability) ?? describeAny(out.capabilitiesAny)
    const childStatuses = [...(out.children ?? []), ...(out.fields ?? [])].map((child) => child.capabilityStatus?.status).filter(Boolean)
    out.capabilityStatus = own ?? (childStatuses.length > 0 ? { status: worstStatus(childStatuses), capabilities: [], drivers: {} } : { status: 'supported', capabilities: [], drivers: {} })
    out.status = out.capabilityStatus.status
    out.statusReason = out.capabilityStatus.statusReason
    if (out.status === 'unsupported') {
      out.editable = false
      if (out.options) out.options = []
    } else {
      out.editable = out.status === 'supported'
    }
    return out
  }
  return tree.map(walk)
}

/** Read-only Volatile config / configForms snapshot, when a DSH ctx is present. */
export function readVolatileSettings(ctx) {
  if (!ctx || typeof ctx !== 'object') return {}
  try {
    const scope = typeof ctx.configForms?.get === 'function' ? ctx.configForms.get(DOCK_SETTINGS_NS) : undefined
    const snap = typeof scope?.snapshot === 'function' ? scope.snapshot() : scope?.accepted
    if (snap && typeof snap === 'object') return { agentLoop: { ...snap } }
  } catch { /* optional host service */ }
  try {
    const described = typeof ctx.settings?.describe === 'function' ? ctx.settings.describe() : undefined
    if (Array.isArray(described)) return { volatile: described.map((item) => ({ ns: item?.ns, revision: item?.revision })) }
  } catch { /* optional host service */ }
  return {}
}

/**
 * Build the redacted unified settings descriptor consumed by the existing
 * `dsh-client-ui-settings-agent-loop` settings surface and the management UI.
 */
export function buildDockSettingsDescriptor(matrix, values = {}, ctx) {
  const tree = annotateSettingsTree(matrix)
  const unsupported = []
  const collect = (node) => {
    if (node.status === 'unsupported') unsupported.push({ id: node.id, statusReason: node.statusReason, capabilities: node.capabilityStatus.capabilities })
    for (const child of [...(node.children ?? []), ...(node.fields ?? [])]) collect(child)
  }
  for (const node of tree) collect(node)
  return {
    entryPoint: DOCK_SETTINGS_ENTRY_POINT,
    namespace: DOCK_SETTINGS_NS,
    source: 'client.js descriptor + ctx.settings Volatile config',
    redacted: true,
    tree,
    unsupported,
    values: { ...readVolatileSettings(ctx), ...(values && typeof values === 'object' ? values : {}) },
  }
}

/**
 * Cordis/browser plugin body. Supplies settings content to the existing
 * agent-loop settings entry point without registering a new settings slot.
 */
export function apply(ctx) {
  const content = buildDockSettingsDescriptor(undefined, {}, ctx)
  if (typeof ctx?.provide === 'function') ctx.provide('agentRuntimeDockSettings', content)
  if (typeof ctx?.effect === 'function') {
    ctx.effect(() => () => {
      if (typeof ctx?.provide === 'function') ctx.provide('agentRuntimeDockSettings', undefined)
    }, 'agentRuntimeDockSettings.dispose()')
  }
}

if (typeof window !== 'undefined' && window.__ModuleLoader__ && typeof window.__ModuleLoader__.load === 'function') {
  window.__ModuleLoader__.load({
    id: 'dsh-agent-runtime-dock',
    factory() {
      return { inject: ['slots', 'configForms'], apply }
    },
  })
}
