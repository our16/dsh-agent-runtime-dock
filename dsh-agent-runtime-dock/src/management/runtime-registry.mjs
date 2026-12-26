/**
 * Runtime Registry — managed external Agent runtimes and their non-model
 * configuration.
 *
 * The registry never stores model/provider/endpoint/credential configuration:
 * those live in DSH and are resolved by the Model Resolver. Only CLI/runtime
 * management configuration (custom executable path, extra args, safe env
 * overrides, timeout, enabled flag, ...) is persisted.
 */

import fs from 'node:fs'
import path from 'node:path'
import { RuntimeManagementError } from './errors.mjs'
import {
  RUNTIME_VERSION_SUPPORT,
  cloneVersionSupport,
  versionSupportForRuntime,
} from '../version-support.mjs'

export const RUNTIME_MODES = Object.freeze(['cli', 'sdk', 'server', 'embedded'])
export const EXIT_POLICIES = Object.freeze(['terminate', 'kill-tree'])
export const RUNTIME_ID_PATTERN = /^[a-z0-9][a-z0-9-]*$/

const ENV_NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/
const RESERVED_ENV_PATTERNS = Object.freeze([
  /API_KEY/i,
  /_KEY$/i,
  /TOKEN/i,
  /SECRET/i,
  /PASSWORD/i,
  /PASSWD/i,
  /BASE_URL/i,
  /ENDPOINT/i,
  /(^|_)MODEL(_|$)/i,
  /(^|_)PROVIDER(_|$)/i,
  /^OPENAI_/i,
  /^ANTHROPIC_/i,
  /^DEEPSEEK_/i,
  /^DASHSCOPE_/i,
  /^OPENCODE_/i,
  /^CLAUDE_/i,
  /^PI_/i,
  /^DSH_MODEL/i,
])

const RESERVED_ARG_FLAGS = Object.freeze([
  '-m',
  '--model',
  '--provider',
  '--base-url',
  '--baseurl',
  '--api-base',
  '--api-key',
  '--apikey',
  '--endpoint',
  '--config',
  '-c',
])

const CONFIG_KEYS = new Set([
  'enabled',
  'customPath',
  'extraArgs',
  'envOverrides',
  'timeoutMs',
  'exitPolicy',
  'autoDetectUpdates',
  'knownPath',
  'connectionProbeArgs',
])

const FORBIDDEN_CONFIG_KEYS = new Set([
  'model',
  'modelId',
  'provider',
  'providerId',
  'endpoint',
  'baseURL',
  'apiKey',
  'apiKeyEnv',
  'secretRef',
  'credentials',
  'modelConfig',
  'temperature',
  'topP',
  'maxTokens',
  'contextWindow',
])

function fail(code, message, details) {
  throw new RuntimeManagementError(code, message, { details })
}

export function isReservedRuntimeEnvName(name) {
  return RESERVED_ENV_PATTERNS.some((pattern) => pattern.test(name))
}

export function isReservedRuntimeArg(arg) {
  const head = String(arg).split('=')[0].toLowerCase()
  return RESERVED_ARG_FLAGS.includes(head)
}

export function validateEnvOverrides(overrides) {
  if (overrides === undefined) return
  if (overrides === null || typeof overrides !== 'object' || Array.isArray(overrides)) {
    fail('RUNTIME_CONFIG_FORBIDDEN', 'envOverrides must be a plain object of string values')
  }
  for (const [name, value] of Object.entries(overrides)) {
    if (!ENV_NAME_PATTERN.test(name)) {
      fail('RUNTIME_CONFIG_FORBIDDEN', `envOverrides key "${name}" is not a valid environment variable name`, { name })
    }
    if (isReservedRuntimeEnvName(name)) {
      fail(
        'RUNTIME_CONFIG_FORBIDDEN',
        `envOverrides cannot set "${name}": model, endpoint, provider and credential variables are owned by DSH`,
        { name },
      )
    }
    if (typeof value !== 'string' || value.includes('\0') || /[\r\n]/.test(value)) {
      fail('RUNTIME_CONFIG_FORBIDDEN', `envOverrides["${name}"] must be a single-line string`, { name })
    }
  }
}

export function validateExtraArgs(args) {
  if (args === undefined) return
  if (!Array.isArray(args)) {
    fail('RUNTIME_CONFIG_FORBIDDEN', 'extraArgs must be an array of strings')
  }
  for (const arg of args) {
    if (typeof arg !== 'string' || arg.includes('\0') || /[\r\n]/.test(arg)) {
      fail('RUNTIME_CONFIG_FORBIDDEN', 'extraArgs entries must be single-line strings', { arg })
    }
    if (isReservedRuntimeArg(arg)) {
      fail(
        'RUNTIME_CONFIG_FORBIDDEN',
        `extraArgs cannot set "${arg}": model/provider/credential flags are generated from DSH model configuration`,
        { arg },
      )
    }
  }
}

function validateCustomPath(value) {
  if (value === undefined || value === null || value === '') return undefined
  if (typeof value !== 'string' || value.includes('\0')) {
    fail('RUNTIME_CONFIG_FORBIDDEN', 'customPath must be a file path string')
  }
  return value
}

export function validateRuntimeConfigPatch(patch) {
  if (patch === null || typeof patch !== 'object' || Array.isArray(patch)) {
    fail('RUNTIME_CONFIG_FORBIDDEN', 'runtime config update must be a plain object')
  }
  for (const key of Object.keys(patch)) {
    if (FORBIDDEN_CONFIG_KEYS.has(key)) {
      fail(
        'RUNTIME_CONFIG_FORBIDDEN',
        `"${key}" cannot be configured on a Runtime: model configuration is owned by DSH and must be resolved through the Model Resolver`,
        { key },
      )
    }
    if (!CONFIG_KEYS.has(key)) {
      fail('RUNTIME_CONFIG_FORBIDDEN', `unknown runtime config field "${key}"`, { key })
    }
  }
  if (patch.enabled !== undefined && typeof patch.enabled !== 'boolean') {
    fail('RUNTIME_CONFIG_FORBIDDEN', 'enabled must be a boolean')
  }
  if (patch.autoDetectUpdates !== undefined && typeof patch.autoDetectUpdates !== 'boolean') {
    fail('RUNTIME_CONFIG_FORBIDDEN', 'autoDetectUpdates must be a boolean')
  }
  if (patch.timeoutMs !== undefined) {
    if (!Number.isSafeInteger(patch.timeoutMs) || patch.timeoutMs < 100 || patch.timeoutMs > 600_000) {
      fail('RUNTIME_CONFIG_FORBIDDEN', 'timeoutMs must be an integer between 100 and 600000')
    }
  }
  if (patch.exitPolicy !== undefined && !EXIT_POLICIES.includes(patch.exitPolicy)) {
    fail('RUNTIME_CONFIG_FORBIDDEN', `exitPolicy must be one of ${EXIT_POLICIES.join(', ')}`)
  }
  if (Object.hasOwn(patch, 'customPath')) validateCustomPath(patch.customPath)
  validateExtraArgs(patch.extraArgs)
  validateEnvOverrides(patch.envOverrides)
  if (patch.knownPath !== undefined && patch.knownPath !== null && typeof patch.knownPath !== 'string') {
    fail('RUNTIME_CONFIG_FORBIDDEN', 'knownPath must be a string or null')
  }
  if (patch.connectionProbeArgs !== undefined) validateExtraArgs(patch.connectionProbeArgs)
}

export function defaultRuntimeConfig() {
  return {
    enabled: true,
    extraArgs: [],
    envOverrides: {},
    timeoutMs: 30_000,
    exitPolicy: 'terminate',
    autoDetectUpdates: true,
  }
}

export const DEFAULT_RUNTIME_DEFINITIONS = Object.freeze([
  Object.freeze({
    id: 'claude-code',
    name: 'Claude Code',
    description: 'Anthropic Claude Code external Agent Runtime',
    driverId: 'claude',
    adapterId: 'claude',
    runtimeMode: 'sdk',
    supportedModes: Object.freeze(['sdk', 'cli']),
    cli: Object.freeze({
      commands: Object.freeze(['claude']),
      versionArgs: Object.freeze(['--version']),
      supportedExtensions: Object.freeze(['.exe', '.cmd', '.bat']),
    }),
    capabilities: Object.freeze({
      toolCalls: true,
      streaming: true,
      nativeSessionResume: true,
      hostToolBridge: false,
    }),
    versionSupport: RUNTIME_VERSION_SUPPORT['claude-code'],
    minVersion: undefined,
  }),
  Object.freeze({
    id: 'opencode',
    name: 'OpenCode',
    description: 'OpenCode external Agent Runtime (CLI or local server)',
    driverId: 'opencode',
    adapterId: 'opencode',
    runtimeMode: 'cli',
    supportedModes: Object.freeze(['cli', 'server']),
    cli: Object.freeze({
      commands: Object.freeze(['opencode']),
      versionArgs: Object.freeze(['--version']),
      supportedExtensions: Object.freeze(['.exe', '.cmd', '.bat']),
    }),
    capabilities: Object.freeze({
      toolCalls: true,
      streaming: true,
      nativeSessionResume: true,
      hostToolBridge: false,
    }),
    versionSupport: RUNTIME_VERSION_SUPPORT.opencode,
    minVersion: undefined,
  }),
  Object.freeze({
    id: 'pi',
    name: 'Pi',
    description: 'Pi external Agent Runtime',
    driverId: 'pi',
    adapterId: 'pi',
    runtimeMode: 'cli',
    supportedModes: Object.freeze(['cli', 'sdk']),
    cli: Object.freeze({
      commands: Object.freeze(['pi']),
      versionArgs: Object.freeze(['--version']),
      supportedExtensions: Object.freeze(['.exe', '.cmd', '.bat']),
    }),
    capabilities: Object.freeze({
      toolCalls: true,
      streaming: true,
      nativeSessionResume: false,
      hostToolBridge: false,
    }),
    versionSupport: RUNTIME_VERSION_SUPPORT.pi,
    minVersion: undefined,
  }),
])

/** File-backed store for runtime management configuration (never model config). */
export class JsonRuntimeConfigStore {
  constructor(filePath) {
    this.filePath = filePath
  }

  load() {
    try {
      const text = fs.readFileSync(this.filePath, 'utf8')
      const parsed = JSON.parse(text)
      return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {}
    } catch (error) {
      if (error?.code === 'ENOENT') return {}
      // Corrupt management state must not take down the Dock; ignore and start clean.
      return {}
    }
  }

  save(snapshot) {
    fs.mkdirSync(path.dirname(this.filePath), { recursive: true })
    const temporary = `${this.filePath}.${process.pid}.tmp`
    fs.writeFileSync(temporary, JSON.stringify(snapshot, null, 2) + '\n', { mode: 0o600 })
    fs.renameSync(temporary, this.filePath)
  }
}

function mergeConfig(base, patch) {
  const next = { ...base, ...patch }
  if (patch.envOverrides !== undefined) next.envOverrides = { ...patch.envOverrides }
  if (patch.extraArgs !== undefined) next.extraArgs = [...patch.extraArgs]
  if (patch.connectionProbeArgs !== undefined) next.connectionProbeArgs = [...patch.connectionProbeArgs]
  return next
}

export class RuntimeRegistry {
  constructor(options = {}) {
    this.definitions = new Map()
    this.configs = new Map()
    this.detection = new Map()
    this.store = options.configStore
    for (const definition of options.definitions ?? DEFAULT_RUNTIME_DEFINITIONS) {
      this.register(definition)
    }
    if (this.store !== undefined) {
      const saved = this.store.load() ?? {}
      for (const [id, stored] of Object.entries(saved.runtimes ?? saved)) {
        if (!this.definitions.has(id)) continue
        try {
          validateRuntimeConfigPatch(stored)
          this.configs.set(id, mergeConfig(this.configs.get(id), stored))
        } catch {
          // Invalid stored management config is ignored rather than applied.
        }
      }
    }
  }

  register(definition) {
    if (definition === null || typeof definition !== 'object' || Array.isArray(definition)) {
      fail('RUNTIME_INVALID', 'runtime definition must be an object')
    }
    if (typeof definition.id !== 'string' || !RUNTIME_ID_PATTERN.test(definition.id)) {
      fail('RUNTIME_INVALID', `runtime id "${String(definition.id)}" is invalid`)
    }
    if (this.definitions.has(definition.id)) {
      fail('RUNTIME_INVALID', `runtime "${definition.id}" is already registered`)
    }
    if (typeof definition.name !== 'string' || definition.name.length === 0) {
      fail('RUNTIME_INVALID', `runtime "${definition.id}" needs a name`)
    }
    if (!RUNTIME_MODES.includes(definition.runtimeMode)) {
      fail('RUNTIME_INVALID', `runtime "${definition.id}" has invalid runtimeMode "${String(definition.runtimeMode)}"`)
    }
    const supported = definition.supportedModes ?? [definition.runtimeMode]
    if (!Array.isArray(supported) || supported.length === 0 || supported.some((mode) => !RUNTIME_MODES.includes(mode))) {
      fail('RUNTIME_INVALID', `runtime "${definition.id}" has invalid supportedModes`)
    }
    const cli = definition.cli
    if (cli !== undefined) {
      if (!Array.isArray(cli.commands) || cli.commands.length === 0 || cli.commands.some((c) => typeof c !== 'string' || c.length === 0)) {
        fail('RUNTIME_INVALID', `runtime "${definition.id}" cli.commands must be non-empty strings`)
      }
      if (cli.versionArgs !== undefined && (!Array.isArray(cli.versionArgs) || cli.versionArgs.some((a) => typeof a !== 'string'))) {
        fail('RUNTIME_INVALID', `runtime "${definition.id}" cli.versionArgs must be strings`)
      }
    }
    const versionSupport = cloneVersionSupport(versionSupportForRuntime(definition))
    const stored = {
      ...definition,
      supportedModes: Object.freeze([...supported]),
      ...(versionSupport === undefined ? {} : { versionSupport: Object.freeze(versionSupport) }),
    }
    this.definitions.set(definition.id, Object.freeze(stored))
    if (!this.configs.has(definition.id)) this.configs.set(definition.id, defaultRuntimeConfig())
  }

  requireDefinition(id) {
    const definition = this.definitions.get(id)
    if (definition === undefined) {
      fail('RUNTIME_UNKNOWN', `Runtime "${String(id)}" is not registered`, {
        runtimeId: id,
        known: [...this.definitions.keys()],
      })
    }
    return definition
  }

  getConfig(id) {
    this.requireDefinition(id)
    return this.configs.get(id)
  }

  getDetection(id) {
    this.requireDefinition(id)
    return this.detection.get(id)
  }

  recordDetection(id, detection) {
    this.requireDefinition(id)
    this.detection.set(id, detection)
    if (detection?.selectedPath && detection.selectedPath !== this.configs.get(id).knownPath) {
      const next = { ...this.configs.get(id), knownPath: detection.selectedPath }
      this.configs.set(id, next)
      this._persist()
    }
    return detection
  }

  updateConfig(id, patch) {
    this.requireDefinition(id)
    validateRuntimeConfigPatch(patch)
    const clean = { ...patch }
    if (Object.hasOwn(clean, 'customPath')) clean.customPath = validateCustomPath(clean.customPath)
    if (clean.knownPath === null) delete clean.knownPath
    const next = mergeConfig(this.configs.get(id), clean)
    if (next.customPath === undefined) delete next.customPath
    this.configs.set(id, next)
    this._persist()
    return next
  }

  setEnabled(id, enabled) {
    return this.updateConfig(id, { enabled })
  }

  _persist() {
    if (this.store === undefined) return
    const runtimes = {}
    for (const [id, config] of this.configs) runtimes[id] = config
    this.store.save({ version: 1, runtimes })
  }

  snapshot(id) {
    const definition = this.requireDefinition(id)
    const config = this.configs.get(id)
    const detection = this.detection.get(id)
    return {
      id: definition.id,
      name: definition.name,
      description: definition.description,
      driverId: definition.driverId,
      adapterId: definition.adapterId,
      runtimeMode: definition.runtimeMode,
      supportedModes: [...definition.supportedModes],
      capabilities: definition.capabilities === undefined ? {} : { ...definition.capabilities },
      cli: definition.cli === undefined ? undefined : { ...definition.cli, commands: [...definition.cli.commands] },
      versionSupport: cloneVersionSupport(definition.versionSupport),
      minVersion: definition.minVersion ?? definition.versionSupport?.minVersion,
      config: { ...config, envOverrides: { ...config.envOverrides }, extraArgs: [...config.extraArgs] },
      detection,
    }
  }

  list() {
    return [...this.definitions.keys()].map((id) => this.snapshot(id))
  }
}
