/**
 * Runtime Launcher — isolated child-process lifecycle for external runtimes.
 *
 * Responsibilities are deliberately narrow: build a sanitized child
 * environment, write adapter-provided temporary config files, spawn the
 * executable (including Windows .cmd/.bat shims), enforce timeouts, redact
 * secrets from captured output, and clean up temporary files/process trees.
 * It does not decide model compatibility (Model Resolver/Adapters own that)
 * and does not implement Agent execution protocols (Drivers own that).
 */

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawn, spawnSync } from 'node:child_process'
import { buildSpawnSpec } from './cli-discovery.mjs'
import { RuntimeManagementError } from './errors.mjs'
import { DEFAULT_GC_TTL_MS, runStartupGc, writeOwnershipMarker } from './state-gc.mjs'

const CHILD_ENV_ALLOWLIST = Object.freeze([
  'PATH', 'Path', 'PATHEXT', 'ComSpec', 'COMSPEC',
  'SystemRoot', 'SYSTEMROOT', 'WINDIR', 'windir',
  'TEMP', 'TMP', 'TMPDIR', 'HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA',
  'HOMEDRIVE', 'HOMEPATH', 'SystemDrive', 'LANG', 'LC_ALL', 'LC_CTYPE', 'LC_MESSAGES', 'TERM',
  'NO_COLOR', 'FORCE_COLOR', 'CI',
  'HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY', 'ALL_PROXY', 'SSL_CERT_FILE', 'SSL_CERT_DIR', 'NODE_EXTRA_CA_CERTS',
  'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_CACHE_HOME', 'XDG_STATE_HOME', 'XDG_RUNTIME_DIR',
])
const SECRET_NAME_PATTERN = /(API_KEY|_KEY$|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL)/i

function fail(code, message, details, cause) {
  throw new RuntimeManagementError(code, message, { details, cause })
}

function isAllowedEnvKey(key, platform) {
  if (platform === 'win32') {
    const upper = key.toUpperCase()
    return CHILD_ENV_ALLOWLIST.some((name) => name.toUpperCase() === upper)
  }
  return CHILD_ENV_ALLOWLIST.includes(key)
}

/**
 * Sanitized base environment for a Runtime child. Ambient model API keys and
 * other DSH secrets are removed; only explicit adapter/launch values are added
 * later.
 */
export function buildSanitizedChildEnv(env = process.env, platform = process.platform, extra = {}) {
  const out = {}
  for (const [key, value] of Object.entries(env)) {
    if (typeof value !== 'string') continue
    if (SECRET_NAME_PATTERN.test(key) && !key.startsWith('XDG_')) continue
    if (isAllowedEnvKey(key, platform)) out[key] = value
  }
  for (const [key, value] of Object.entries(extra)) {
    if (typeof value === 'string') out[key] = value
  }
  return out
}

export function redactText(text, secrets = []) {
  let output = String(text ?? '')
  for (const secret of secrets) {
    if (typeof secret === 'string' && secret.length >= 4) {
      output = output.split(secret).join('[REDACTED]')
    }
  }
  output = output.replace(/\b(sk-[A-Za-z0-9_-]{8,}|Bearer\s+[A-Za-z0-9._~+/=-]{12,})\b/g, '[REDACTED]')
  return output
}

function ensurePathInside(root, candidate) {
  const rootResolved = path.resolve(root)
  const candidateResolved = path.resolve(candidate)
  if (candidateResolved !== rootResolved && !candidateResolved.startsWith(rootResolved + path.sep)) {
    fail('LAUNCH_FAILED', 'adapter attempted to write a temporary file outside its isolated directory')
  }
  return candidateResolved
}

function removePath(target) {
  if (typeof target !== 'string' || target.length === 0) return
  try {
    fs.rmSync(target, { recursive: true, force: true })
  } catch {
    // best-effort cleanup
  }
}

export function killProcessTree(child, options = {}) {
  const platform = options.platform ?? process.platform
  if (!child || child.exitCode !== null || child.killed) return
  const pid = child.pid
  if (platform === 'win32' && Number.isInteger(pid)) {
    try {
      spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore', timeout: 5000 })
    } catch {
      try { child.kill() } catch { /* ignore */ }
    }
    return
  }
  try { child.kill('SIGTERM') } catch { /* ignore */ }
  const timer = setTimeout(() => {
    try { child.kill('SIGKILL') } catch { /* ignore */ }
  }, 750)
  timer.unref?.()
}

export class RuntimeLauncher {
  /**
   * @param {{
   *   platform?: NodeJS.Platform,
   *   env?: Record<string,string>,
   *   tempRoot?: string,
   *   spawnImpl?: Function,
   *   killTree?: Function,
   *   now?: () => number,
   *   maxCaptureBytes?: number,
   * }} options
   */
  constructor(options = {}) {
    this.platform = options.platform ?? process.platform
    this.env = options.env ?? process.env
    this.tempRoot = options.tempRoot ?? os.tmpdir()
    this.spawnImpl = options.spawnImpl ?? spawn
    this.killTree = options.killTree ?? ((child) => killProcessTree(child, { platform: this.platform }))
    this.now = options.now ?? Date.now
    this.maxCaptureBytes = options.maxCaptureBytes ?? 1024 * 1024
    this.gcTtlMs = options.gcTtlMs ?? DEFAULT_GC_TTL_MS
    this.isProcessAlive = options.isProcessAlive
    this.active = new Set()
    this.tempDirs = new Set()
  }

  createTempDir(options = {}) {
    fs.mkdirSync(this.tempRoot, { recursive: true })
    const dir = fs.mkdtempSync(path.join(this.tempRoot, 'dsh-runtime-launch-'))
    try { fs.chmodSync(dir, 0o700) } catch { /* Windows */ }
    // Ownership marker for crash/abnormal-exit GC: plugin name, pid, creation
    // time, and an optional one-way session id digest (never the raw id/secret).
    try {
      writeOwnershipMarker(dir, {
        pid: process.pid,
        createdAt: this.now(),
        sessionId: options?.sessionId ?? options?.ownerSessionId ?? options?.dshSessionId,
      })
    } catch { /* marker is best-effort; normal exit cleanup still removes the dir */ }
    this.tempDirs.add(dir)
    return dir
  }

  /** Startup GC for stale launch temp dirs and OpenCode state dirs (best-effort). */
  async startupGc(options = {}) {
    const { stateRoot, tempRoot, ttlMs, isProcessAlive, ...rest } = options
    const ownerAlive = isProcessAlive ?? this.isProcessAlive
    return runStartupGc({
      ...rest,
      tempRoot: tempRoot ?? this.tempRoot,
      stateRoot,
      ttlMs: ttlMs ?? this.gcTtlMs,
      now: this.now,
      ...(ownerAlive === undefined ? {} : { isProcessAlive: ownerAlive }),
      skipTempDirs: [...(rest.skipTempDirs ?? []), ...this.tempDirs],
    })
  }

  cleanupSpec(spec) {
    if (!spec) return
    for (const target of spec.cleanupPaths ?? []) removePath(target)
    if (spec.tempDir) {
      removePath(spec.tempDir)
      this.tempDirs.delete(spec.tempDir)
    }
  }

  /**
   * Build an isolated launch specification from an adapter's generated config.
   * No secret value may appear in argv or temp files; only the child env gets it.
   */
  prepareLaunch(input) {
    const {
      runtimeId,
      executable,
      adapter,
      modelConfig,
      secretValue,
      runtimeConfig = {},
      extraArgs = [],
      allowUnverified = false,
      runtimeVersion,
      env: inputEnv = this.env,
      cwd,
    } = input
    if (typeof executable !== 'string' || executable.length === 0) {
      fail('CLI_NOT_FOUND', 'Runtime launcher has no executable path')
    }
    let tempDir
    if (adapter?.requiresTempDir === true) {
      tempDir = this.createTempDir({
        sessionId: input.sessionId ?? input.ownerSessionId ?? input.dshSessionId,
        runtimeId,
      })
    }
    let launch
    try {
      launch = adapter.buildLaunchConfig(modelConfig, {
        secretValue,
        tempDir,
        allowUnverified,
        runtimeVersion,
      })
    } catch (error) {
      if (tempDir) this.cleanupSpec({ tempDir })
      throw error
    }
    const directories = []
    for (const directory of launch.directories ?? []) {
      if (typeof directory !== 'string' || directory.length === 0) {
        this.cleanupSpec({ tempDir })
        fail('LAUNCH_FAILED', 'adapter returned an invalid temporary directory')
      }
      const target = ensurePathInside(tempDir ?? this.tempRoot, path.isAbsolute(directory) ? directory : path.join(tempDir, directory))
      if (tempDir && target !== path.resolve(tempDir) && !target.startsWith(path.resolve(tempDir) + path.sep)) {
        this.cleanupSpec({ tempDir })
        fail('LAUNCH_FAILED', 'adapter attempted to create a directory outside its temporary directory')
      }
      directories.push(target)
    }
    const files = []
    for (const file of launch.files ?? []) {
      const target = ensurePathInside(tempDir ?? this.tempRoot, path.isAbsolute(file.path) ? file.path : path.join(tempDir, file.path))
      if (tempDir && target !== path.resolve(tempDir) && !target.startsWith(path.resolve(tempDir) + path.sep)) {
        this.cleanupSpec({ tempDir })
        fail('LAUNCH_FAILED', 'adapter attempted to write outside its temporary directory')
      }
      if (typeof secretValue === 'string' && secretValue.length >= 4 && String(file.content).includes(secretValue)) {
        this.cleanupSpec({ tempDir })
        fail('LAUNCH_FAILED', 'refusing to write a secret value into an adapter temporary file')
      }
      files.push({ path: target, content: file.content, mode: file.mode ?? 0o600 })
    }
    const args = [...(runtimeConfig.extraArgs ?? []), ...(extraArgs ?? []), ...(launch.args ?? [])]
    for (const arg of args) {
      if (typeof secretValue === 'string' && secretValue.length >= 4 && String(arg).includes(secretValue)) {
        this.cleanupSpec({ tempDir })
        fail('LAUNCH_FAILED', 'refusing to pass a secret value on the command line')
      }
    }
    const base = buildSanitizedChildEnv(inputEnv, this.platform)
    const childEnv = {
      ...base,
      ...(runtimeConfig.envOverrides ?? {}),
      ...(launch.env ?? {}),
    }
    // Remove any ambient secret that an adapter did not explicitly inject.
    if (secretValue === undefined) {
      for (const key of Object.keys(childEnv)) {
        if (SECRET_NAME_PATTERN.test(key) && childEnv[key] === inputEnv[key]) delete childEnv[key]
      }
    }
    try {
      for (const directory of directories) {
        fs.mkdirSync(directory, { recursive: true, mode: 0o700 })
      }
      for (const file of files) {
        fs.mkdirSync(path.dirname(file.path), { recursive: true })
        fs.writeFileSync(file.path, file.content, { mode: file.mode })
        try { fs.chmodSync(file.path, file.mode) } catch { /* Windows */ }
      }
    } catch (error) {
      this.cleanupSpec({ tempDir })
      fail('LAUNCH_FAILED', `could not write runtime temporary config: ${error?.message ?? error}`, undefined, error)
    }
    return {
      runtimeId,
      executable,
      args,
      env: childEnv,
      cwd,
      tempDir,
      cleanupPaths: [...(launch.cleanupPaths ?? []), ...(tempDir ? [] : [])],
      warnings: [...(launch.warnings ?? [])],
      appliedParameters: launch.appliedParameters ?? [],
      unsupportedParameters: launch.unsupportedParameters ?? [],
      compatibility: launch.compatibility,
      generatedConfig: launch.generatedConfig,
      secrets: typeof secretValue === 'string' && secretValue.length > 0 ? [secretValue] : [],
    }
  }

  launch(spec, options = {}) {
    const timeoutMs = options.timeoutMs ?? 30_000
    const startedAt = this.now()
    let child
    let spawnSpec
    try {
      spawnSpec = buildSpawnSpec(spec.executable, spec.args, { platform: this.platform, env: spec.env })
      child = this.spawnImpl(spawnSpec.command, spawnSpec.args, {
        cwd: spec.cwd,
        env: spec.env,
        windowsHide: true,
        windowsVerbatimArguments: spawnSpec.windowsVerbatimArguments,
        shell: false,
        // M3-A finding: OpenCode 2.6.7's `run` launcher hangs when its stdin
        // is an open pipe; closed stdin (default) works and is sufficient for
        // non-interactive Runtime launches. Drivers that need stdin can opt in.
        stdio: [options.stdin === 'pipe' ? 'pipe' : 'ignore', 'pipe', 'pipe'],
      })
    } catch (error) {
      this.cleanupSpec(spec)
      fail('LAUNCH_FAILED', `could not start Runtime "${spec.runtimeId}": ${error?.message ?? error}`, { runtimeId: spec.runtimeId }, error)
    }
    const secrets = spec.secrets ?? []
    const stdoutChunks = []
    const stderrChunks = []
    let capturedBytes = 0
    const capture = (target, chunk) => {
      const text = redactText(chunk.toString('utf8'), secrets)
      const remaining = Math.max(0, this.maxCaptureBytes - capturedBytes)
      if (remaining > 0) {
        const piece = text.slice(0, remaining)
        target.push(piece)
        capturedBytes += piece.length
      }
    }
    let timedOut = false
    let stopping = false
    let cleaned = false
    let settled = false
    let timer
    let killFallback
    let resolveExit
    const exited = new Promise((resolve) => { resolveExit = resolve })
    const cleanup = () => {
      if (cleaned) return
      cleaned = true
      this.cleanupSpec(spec)
    }
    const finish = (code, signal, error) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      clearTimeout(killFallback)
      cleanup()
      this.active.delete(handle)
      resolveExit({
        ok: !timedOut && error === undefined && code === 0,
        runtimeId: spec.runtimeId,
        pid: child.pid,
        code,
        signal: signal ?? undefined,
        timedOut,
        error,
        stdout: stdoutChunks.join(''),
        stderr: stderrChunks.join(''),
        durationMs: this.now() - startedAt,
        warnings: spec.warnings,
      })
    }
    const handle = {
      runtimeId: spec.runtimeId,
      pid: child.pid,
      child,
      startedAt,
      exited,
      get timedOut() { return timedOut },
      get stopped() { return stopping },
      stop: () => {
        if (settled || stopping) return
        stopping = true
        this.killTree(child)
      },
      wait: () => exited,
    }
    this.active.add(handle)
    child.stdout?.on('data', (chunk) => {
      capture(stdoutChunks, chunk)
      options.onStdout?.(redactText(chunk.toString('utf8'), secrets))
    })
    child.stderr?.on('data', (chunk) => {
      capture(stderrChunks, chunk)
      options.onStderr?.(redactText(chunk.toString('utf8'), secrets))
    })
    child.on('error', (error) => {
      finish(null, null, { code: error?.code, message: error?.message ?? String(error) })
    })
    child.on('close', (code, signal) => finish(code, signal, undefined))
    timer = setTimeout(() => {
      if (settled) return
      timedOut = true
      stopping = true
      this.killTree(child)
      killFallback = setTimeout(() => {
        finish(null, null, { code: 'LAUNCH_TIMEOUT', message: `Runtime exceeded timeout of ${timeoutMs}ms` })
      }, 500)
      killFallback.unref?.()
    }, timeoutMs)
    timer.unref?.()
    if (options.signal) {
      const onAbort = () => handle.stop()
      if (options.signal.aborted) onAbort()
      else options.signal.addEventListener('abort', onAbort, { once: true })
      void exited.finally(() => options.signal.removeEventListener('abort', onAbort))
    }
    return handle
  }

  async runOnce(spec, options = {}) {
    const handle = this.launch(spec, options)
    return handle.exited
  }

  dispose() {
    for (const handle of [...this.active]) {
      try { handle.stop('disposed') } catch { /* ignore */ }
    }
    for (const dir of [...this.tempDirs]) {
      removePath(dir)
    }
    this.tempDirs.clear()
  }
}
