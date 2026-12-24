/**
 * CLI discovery and safe process probing for the Runtime Management layer.
 *
 * Discovery never runs installers or shell scripts: it only checks files and
 * (when asked) executes the candidate CLI with its configured version/probe
 * arguments. On Windows, `.cmd`/`.bat` shims are launched through `cmd.exe`
 * explicitly while `.exe` binaries are spawned directly; Node cannot spawn
 * batch shims directly.
 */

import fs from 'node:fs'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { RuntimeManagementError } from './errors.mjs'

const WINDOWS_EXECUTABLE_EXTENSIONS = Object.freeze(['.exe', '.cmd', '.bat', '.com'])
const PROBE_ENV_ALLOWLIST = Object.freeze([
  'PATH', 'Path', 'PATHEXT', 'ComSpec', 'COMSPEC',
  'SystemRoot', 'SYSTEMROOT', 'WINDIR', 'windir',
  'TEMP', 'TMP', 'TMPDIR', 'HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA',
  'HOMEDRIVE', 'HOMEPATH', 'SystemDrive', 'LANG', 'LC_ALL', 'LC_CTYPE', 'TERM',
  'NO_COLOR', 'CI',
])

function envValue(env, name, platform = process.platform) {
  if (platform !== 'win32') return env[name]
  const target = name.toUpperCase()
  for (const [key, value] of Object.entries(env)) {
    if (key.toUpperCase() === target) return value
  }
  return undefined
}

export function splitPathList(value, platform = process.platform) {
  if (typeof value !== 'string' || value.length === 0) return []
  const delimiter = platform === 'win32' ? ';' : ':'
  return value.split(delimiter).map((part) => part.trim()).filter(Boolean)
}

export function isSupportedExecutable(filePath, platform = process.platform) {
  if (typeof filePath !== 'string' || filePath.length === 0) return false
  if (platform !== 'win32') return true
  const ext = path.extname(filePath).toLowerCase()
  return WINDOWS_EXECUTABLE_EXTENSIONS.includes(ext)
}

function safeRealpath(filePath) {
  try {
    return fs.realpathSync(filePath)
  } catch {
    return path.resolve(filePath)
  }
}

function isFile(filePath) {
  try {
    return fs.statSync(filePath).isFile()
  } catch {
    return false
  }
}

function canonicalKey(filePath, platform) {
  const real = safeRealpath(filePath)
  return platform === 'win32' ? real.toLowerCase() : real
}

export function windowsGlobalDirectories(env, platform = process.platform) {
  if (platform !== 'win32') return []
  const dirs = []
  const appData = envValue(env, 'APPDATA', platform)
  const localAppData = envValue(env, 'LOCALAPPDATA', platform)
  const userProfile = envValue(env, 'USERPROFILE', platform)
  if (appData) dirs.push({ path: path.join(appData, 'npm'), source: 'npm-global' })
  if (localAppData) {
    dirs.push({ path: path.join(localAppData, 'pnpm'), source: 'pnpm-global' })
    dirs.push({ path: path.join(localAppData, 'pnpm', 'bin'), source: 'pnpm-global' })
  }
  if (userProfile) dirs.push({ path: path.join(userProfile, '.local', 'bin'), source: 'user-bin' })
  return dirs
}

function candidateFileNames(command, platform) {
  if (platform !== 'win32') return [command]
  const ext = path.extname(command).toLowerCase()
  if (WINDOWS_EXECUTABLE_EXTENSIONS.includes(ext)) return [command]
  return ['.exe', '.cmd', '.bat', '.com'].map((suffix) => `${command}${suffix}`)
}

function addCandidate(candidates, seen, { filePath, source, command }, platform) {
  if (!isFile(filePath)) return false
  if (!isSupportedExecutable(filePath, platform)) return false
  const key = canonicalKey(filePath, platform)
  if (seen.has(key)) return false
  seen.add(key)
  candidates.push({ path: path.resolve(filePath), realPath: safeRealpath(filePath), source, command })
  return true
}

/**
 * Discover candidate executables for one runtime.
 *
 * @param {{
 *   runtime: object,
 *   config?: object,
 *   env?: Record<string,string>,
 *   platform?: NodeJS.Platform,
 *   enabled?: boolean,
 * }} input
 */
export function discoverRuntime(input) {
  const runtime = input.runtime
  const config = input.config ?? {}
  const env = input.env ?? process.env
  const platform = input.platform ?? process.platform
  const cli = runtime.cli
  if (cli === undefined) {
    return {
      runtimeId: runtime.id,
      found: false,
      selectedPath: undefined,
      candidates: [],
      duplicates: [],
      searchedDirs: [],
      warnings: [],
      errors: [],
      supported: false,
    }
  }
  const commands = [...cli.commands]
  const candidates = []
  const seen = new Set()
  const warnings = []
  const errors = []
  const searchedDirs = []

  if (config.customPath) {
    const custom = path.resolve(config.customPath)
    if (!isFile(custom)) {
      warnings.push({ code: 'CUSTOM_PATH_NOT_FOUND', path: custom })
    } else if (!isSupportedExecutable(custom, platform)) {
      warnings.push({ code: 'CUSTOM_PATH_UNSUPPORTED', path: custom })
    } else {
      addCandidate(candidates, seen, { filePath: custom, source: 'custom', command: path.basename(custom) }, platform)
    }
  }

  if (config.knownPath) {
    const known = path.resolve(config.knownPath)
    if (isFile(known) && isSupportedExecutable(known, platform)) {
      addCandidate(candidates, seen, { filePath: known, source: 'registry', command: path.basename(known) }, platform)
    }
  }

  const pathDirs = splitPathList(envValue(env, 'PATH', platform), platform)
  for (const dir of pathDirs) {
    if (!dir) continue
    searchedDirs.push({ path: dir, source: 'path' })
    for (const command of commands) {
      for (const fileName of candidateFileNames(command, platform)) {
        addCandidate(candidates, seen, { filePath: path.join(dir, fileName), source: 'path', command }, platform)
      }
    }
  }

  for (const entry of windowsGlobalDirectories(env, platform)) {
    searchedDirs.push({ path: entry.path, source: entry.source })
    for (const command of commands) {
      for (const fileName of candidateFileNames(command, platform)) {
        addCandidate(candidates, seen, { filePath: path.join(entry.path, fileName), source: entry.source, command }, platform)
      }
    }
  }

  const selected = candidates[0]
  const duplicates = selected === undefined
    ? []
    : candidates.slice(1).filter((candidate) => canonicalKey(candidate.path, platform) !== canonicalKey(selected.path, platform))
  return {
    runtimeId: runtime.id,
    found: selected !== undefined,
    selectedPath: selected?.path,
    selectedSource: selected?.source,
    executableKind: selected === undefined ? undefined : path.extname(selected.path).toLowerCase() || 'binary',
    candidates,
    duplicates,
    searchedDirs,
    warnings,
    errors,
    supported: true,
  }
}

export function buildIsolatedProbeEnv(env = process.env, platform = process.platform) {
  const out = {}
  for (const [key, value] of Object.entries(env)) {
    if (typeof value !== 'string') continue
    const match = platform === 'win32'
      ? PROBE_ENV_ALLOWLIST.some((name) => name.toUpperCase() === key.toUpperCase())
      : PROBE_ENV_ALLOWLIST.includes(key)
    if (match) out[key] = value
  }
  return out
}

function quoteCmdArgument(arg) {
  if (arg === '') return '""'
  // Inside a cmd.exe command line, percent signs expand variables and a
  // newline/NUL would terminate the command; validated args reject newlines.
  if (!/[\s"&|<>^()]/.test(arg) && !arg.includes('%')) return arg
  return `"${arg.replace(/"/g, '""').replace(/%/g, '%%')}"`
}

export function buildSpawnSpec(executable, args = [], options = {}) {
  const platform = options.platform ?? process.platform
  const env = options.env ?? process.env
  if (platform === 'win32' && /\.(cmd|bat)$/i.test(executable)) {
    if (!isSupportedExecutable(executable, platform)) {
      throw new RuntimeManagementError('CLI_UNSUPPORTED_EXECUTABLE', `Unsupported Windows executable "${executable}"`)
    }
    const comspec = envValue(env, 'ComSpec', platform) ?? envValue(env, 'COMSPEC', platform) ?? process.env.ComSpec ?? 'cmd.exe'
    const inner = `"${executable}"${args.length > 0 ? ` ${args.map(quoteCmdArgument).join(' ')}` : ''}`
    // cmd.exe /s /c strips the outer pair of quotes; wrap the whole command so
    // a quoted executable path containing spaces survives.
    const line = `"${inner}"`
    return {
      command: comspec,
      args: ['/d', '/s', '/c', line],
      windowsVerbatimArguments: true,
    }
  }
  return {
    command: executable,
    args: [...args],
    windowsVerbatimArguments: false,
  }
}

function appendCapped(target, chunk, maxBytes) {
  if (target.length >= maxBytes) return
  const text = chunk.toString('utf8')
  target.push(text.slice(0, Math.max(0, maxBytes - target.length)))
}

/**
 * Execute one short, bounded CLI probe (for example `--version`). The process
 * receives only an allowlisted environment so probes cannot read DSH secrets.
 */
export function runCliProbe(input) {
  const {
    executable,
    args = [],
    env = process.env,
    platform = process.platform,
    cwd,
    timeoutMs = 10_000,
    maxOutputBytes = 64 * 1024,
    spawnImpl = spawn,
    signal,
  } = input
  return new Promise((resolve) => {
    const startedAt = Date.now()
    let child
    try {
      const spec = buildSpawnSpec(executable, args, {
        platform,
        env: { ...env, ComSpec: envValue(env, 'ComSpec', platform) ?? envValue(env, 'COMSPEC', platform) ?? process.env.ComSpec ?? 'cmd.exe' },
      })
      child = spawnImpl(spec.command, spec.args, {
        cwd,
        env: buildIsolatedProbeEnv(env, platform),
        windowsHide: true,
        windowsVerbatimArguments: spec.windowsVerbatimArguments,
        shell: false,
        stdio: ['ignore', 'pipe', 'pipe'],
        signal,
      })
    } catch (error) {
      resolve({
        ok: false,
        executable,
        args,
        timedOut: false,
        stdout: '',
        stderr: '',
        error: { code: error?.code, message: error?.message ?? String(error) },
        durationMs: Date.now() - startedAt,
      })
      return
    }
    const stdout = []
    const stderr = []
    let timedOut = false
    let settled = false
    const finish = (result) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      signal?.removeEventListener?.('abort', onAbort)
      resolve({
        ok: result.ok,
        executable,
        args: [...args],
        code: result.code,
        signal: result.signal,
        timedOut,
        stdout: stdout.join('').trim(),
        stderr: stderr.join('').trim(),
        error: result.error,
        durationMs: Date.now() - startedAt,
      })
    }
    child.stdout?.on('data', (chunk) => appendCapped(stdout, chunk, maxOutputBytes))
    child.stderr?.on('data', (chunk) => appendCapped(stderr, chunk, maxOutputBytes))
    const timer = setTimeout(() => {
      timedOut = true
      try { child.kill() } catch { /* already exited */ }
      finish({ ok: false, error: { code: 'LAUNCH_TIMEOUT', message: `probe timed out after ${timeoutMs}ms` } })
    }, timeoutMs)
    const onAbort = () => {
      try { child.kill() } catch { /* already exited */ }
    }
    signal?.addEventListener?.('abort', onAbort, { once: true })
    child.on('error', (error) => {
      finish({ ok: false, error: { code: error?.code, message: error?.message ?? String(error) } })
    })
    child.on('close', (code, closeSignal) => {
      finish({
        ok: code === 0 && !timedOut,
        code,
        signal: closeSignal ?? undefined,
      })
    })
  })
}

export function parseCliVersion(text) {
  if (typeof text !== 'string') return undefined
  const match = /(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?)/.exec(text)
  return match?.[1]
}

/**
 * Discover and probe one runtime: selected executable + version probe.
 * Authentication is intentionally not inferred here.
 */
export async function detectRuntimeCli(input) {
  const runtime = input.runtime
  const config = input.config ?? {}
  const discovery = discoverRuntime({ runtime, config, env: input.env, platform: input.platform })
  if (!discovery.found) {
    return { discovery, probe: undefined, version: undefined }
  }
  const args = runtime.cli?.versionArgs ?? ['--version']
  const probe = await (input.runProbe ?? runCliProbe)({
    executable: discovery.selectedPath,
    args,
    env: input.env ?? process.env,
    platform: input.platform ?? process.platform,
    cwd: input.cwd,
    timeoutMs: input.timeoutMs ?? config.timeoutMs ?? 10_000,
    signal: input.signal,
  })
  if (probe === undefined) {

    return { discovery, probe: undefined, version: undefined }
  }
  const version = parseCliVersion(probe.stdout) ?? parseCliVersion(probe.stderr)
  return { discovery, probe, version }
}
