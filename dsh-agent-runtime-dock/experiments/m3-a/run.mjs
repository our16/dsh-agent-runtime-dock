/**
 * M3-A — OpenCode SDK/CLI Runtime real-machine verification.
 *
 * Runs two isolated temporary DSH Profiles (never the production profile):
 *   1. real-deepseek: real DSH `llm-deepseek` config (deepseek-official /
 *      deepseek-flash) + real DEEPSEEK_API_KEY read in memory from the user's
 *      existing DSH credential store and passed only via child env. OpenCode
 *      v2.6.7 is launched by the production M2 Model Adapter + Runtime
 *      Launcher and must complete a real model request/stream.
 *   2. local-mock: DSH `llm-deepseek` baseURL overridden to a local
 *      Anthropic-compatible SSE mock server (fake credential). Proves that
 *      OpenCode calls the DSH-specified endpoint/model with the DSH-injected
 *      credential and streams the response, without any external API call.
 *
 * No credential value is ever written to reports/logs.
 */

import { spawn, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import http from 'node:http'
import net from 'node:net'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { RuntimeLauncher } from '../../src/management/runtime-launcher.mjs'
import { openCodeModelAdapter } from '../../src/management/model-adapters.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const REPO_PACKAGE = path.resolve(HERE, '..', '..')
const PROBE_PACKAGE = path.join(HERE, 'fixtures', 'm3a-opencode-probe')
const M3_ROOT = process.env.M3A_ROOT ?? 'C:/Users/mongezheng/AppData/Local/Temp/opencode/m3-opencode'
const OPENCODE_EXE = process.env.M3A_OPENCODE_PATH ?? path.join(M3_ROOT, 'cli', 'bin', 'opencode.exe')
const DSH_HOME = path.join(M3_ROOT, 'm3a-dsh-home')
const LOGS_DIR = path.join(HERE, 'logs')
const DSH_CMD = process.env.DSH_CMD ?? path.join(process.env.LOCALAPPDATA ?? path.join(os.homedir(), 'AppData', 'Local'), 'Programs', 'DeepSeek Harness', 'resources', 'runtime', 'cli', 'bin', 'dsh.cmd')
const DSH_YAML = path.join(os.tmpdir(), 'opencode', 'dsh-0.3.0-rc.5-asar', 'dsh', 'node_modules', 'yaml', 'dist', 'index.js')
const CREDENTIAL_FILE = path.join(os.homedir(), '.dsh', '.credentials.yaml')
const FAKE_SECRET = 'sk-m3a-local-mock-secret-1234567890'
const OPENCODE_PROMPT_REAL = 'Reply with exactly: M3A_OK'
const OPENCODE_PROMPT_MOCK = 'M3A_OPENCODE_MOCK Reply with exactly: LOCAL_MOCK_OK'

const checks = []
const secretsToRedact = []
const check = (id, ok, detail) => {
  checks.push({ id, ok: Boolean(ok), ...(detail === undefined ? {} : { detail: safe(detail) }) })
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${id}${ok || detail === undefined ? '' : ` — ${JSON.stringify(safe(detail))}`}`)
}

function redact(text) {
  let out = String(text ?? '')
  for (const secret of secretsToRedact) {
    if (typeof secret === 'string' && secret.length >= 4) out = out.split(secret).join('[REDACTED]')
  }
  out = out.replace(/\b(sk-[A-Za-z0-9_-]{8,})\b/g, '[REDACTED]')
  return out
}

function safe(value) {
  if (value === undefined || value === null) return value
  if (typeof value === 'string') return redact(value)
  if (typeof value === 'number' || typeof value === 'boolean') return value
  if (Array.isArray(value)) return value.map(safe)
  if (typeof value === 'object') {
    const out = {}
    for (const [key, item] of Object.entries(value)) out[key] = safe(item)
    return out
  }
  return String(value)
}

async function loadRealDeepSeekKey() {
  if (process.env.M3A_USE_REAL_KEY === '0') return undefined
  if (!fs.existsSync(CREDENTIAL_FILE)) return undefined
  try {
    const yamlModule = await import(new URL(`file:///${DSH_YAML.replace(/\\/g, '/')}`).href)
    const YAML = yamlModule.default
    const parsed = YAML.parse(fs.readFileSync(CREDENTIAL_FILE, 'utf8'))
    const value = parsed?.refs?.DEEPSEEK_API_KEY
    return typeof value === 'string' && value.length > 10 ? value : undefined
  } catch {
    return undefined
  }
}

function resolveLauncher() {
  const runtimeDir = path.resolve(path.dirname(DSH_CMD), '..', '..')
  const appRoot = path.resolve(runtimeDir, '..', '..')
  return {
    exe: path.join(appRoot, 'DeepSeek Harness.exe'),
    cliJs: path.join(runtimeDir, '..', 'app.asar', 'dsh', 'node_modules', '@deepseek-ai', 'dsh-desktop-host', 'lib', 'cli.js'),
  }
}

function ensureJunction(linkPath, target) {
  fs.mkdirSync(path.dirname(linkPath), { recursive: true })
  try {
    const stat = fs.lstatSync(linkPath)
    if (stat.isSymbolicLink() || stat.isDirectory()) {
      if (fs.realpathSync(linkPath).toLowerCase() === fs.realpathSync(target).toLowerCase()) return
      fs.rmSync(linkPath, { recursive: true, force: true })
    }
  } catch { /* absent */ }
  fs.symlinkSync(target, linkPath, 'junction')
}

function prepareProfile(profileName, options = {}) {
  const profileDir = path.join(DSH_HOME, 'profiles', profileName)
  const workDir = path.join(DSH_HOME, 'work', profileName)
  fs.rmSync(profileDir, { recursive: true, force: true })
  fs.rmSync(path.join(DSH_HOME, 'sessions'), { recursive: true, force: true })
  fs.rmSync(workDir, { recursive: true, force: true })
  fs.mkdirSync(profileDir, { recursive: true })
  fs.mkdirSync(workDir, { recursive: true })
  const manifest = {
    name: `dsh-profile-${profileName}`,
    private: true,
    dependencies: {
      'dsh-agent-runtime-dock': `link:${REPO_PACKAGE.replace(/\\/g, '/')}`,
      'm3a-opencode-probe': `link:${PROBE_PACKAGE.replace(/\\/g, '/')}`,
    },
    dsh: { profile: { bundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-headless', 'dsh-agent-runtime-dock'] } },
  }
  fs.writeFileSync(path.join(profileDir, 'package.json'), JSON.stringify(manifest, null, 2) + '\n')
  const patch = [
    '# M3-A temporary test profile user layer (never production).',
    '- id: agent-runtime-dock',
    '  config:',
    '    nativeDriverId: native',
    '    defaultDriver: native',
    '    maxParallelToolCalls: 1',
    '    sessionDrivers: {}',
    '    management:',
    '      persist: false',
    '      autoDetectOnStart: false',
    '      console:',
    '        enabled: false',
  ]
  if (options.mockBaseURL) {
    patch.push(
      '',
      '- id: llm-deepseek',
      '  config:',
      `    baseURL: '${options.mockBaseURL}'`,
    )
  }
  patch.push(
    '',
    '- insert:',
    '    - id: m3a-opencode-probe',
    '      name: m3a-opencode-probe',
    '',
  )
  fs.writeFileSync(path.join(profileDir, 'cordis.patch.yml'), patch.join('\n'))
  fs.writeFileSync(path.join(profileDir, 'cordis.yml'), '[]\n')
  fs.writeFileSync(path.join(profileDir, 'pnpm-workspace.yaml'), 'packages:\n  - .\nnodeLinker: hoisted\nautoInstallPeers: false\n')
  ensureJunction(path.join(profileDir, 'node_modules', 'dsh-agent-runtime-dock'), REPO_PACKAGE)
  ensureJunction(path.join(profileDir, 'node_modules', 'm3a-opencode-probe'), PROBE_PACKAGE)
  return { profileDir, workDir }
}

function runDsh(profileName, args, label, env) {
  const { exe, cliJs } = resolveLauncher()
  return new Promise((resolve) => {
    const child = spawn(exe, ['--expose-internals', cliJs, ...args], {
      cwd: path.join(DSH_HOME, 'work', profileName),
      env: { ...process.env, DSH_HOME, ELECTRON_RUN_AS_NODE: '1', ...env },
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let stdoutRaw = ''
    let stderrRaw = ''
    let timedOut = false
    const timer = setTimeout(() => {
      timedOut = true
      try { spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' }) } catch { /* ignore */ }
    }, 240000)
    child.stdout.on('data', (chunk) => { stdoutRaw += chunk.toString('utf8') })
    child.stderr.on('data', (chunk) => { stderrRaw += chunk.toString('utf8') })
    child.on('error', (error) => {
      clearTimeout(timer)
      const safeStderr = redact(`spawn error: ${error?.message ?? error}`)
      fs.writeFileSync(path.join(LOGS_DIR, `${label}.stdout.txt`), '')
      fs.writeFileSync(path.join(LOGS_DIR, `${label}.stderr.txt`), safeStderr)
      resolve({ status: null, stdout: '', stderr: `spawn error: ${error?.message ?? error}`, safeStdout: '', safeStderr })
    })
    child.on('close', (code, signal) => {
      clearTimeout(timer)
      const stdoutSafe = redact(stdoutRaw)
      const stderrSafe = redact(stderrRaw)
      fs.writeFileSync(path.join(LOGS_DIR, `${label}.stdout.txt`), stdoutSafe)
      fs.writeFileSync(path.join(LOGS_DIR, `${label}.stderr.txt`), stderrSafe)
      resolve({
        status: code,
        signal: signal ?? (timedOut ? 'TIMEOUT' : undefined),
        stdout: stdoutRaw,
        stderr: stderrRaw,
        safeStdout: stdoutSafe,
        safeStderr: stderrSafe,
      })
    })
  })
}

function parseJsonLines(text) {
  const events = []
  for (const line of String(text ?? '').split(/\r?\n/)) {
    const trimmed = line.trim()
    if (!trimmed.startsWith('{')) continue
    try { events.push(JSON.parse(trimmed)) } catch { /* ignore */ }
  }
  return events
}

function createAnthropicMockServer() {
  const requests = []
  const server = http.createServer((req, res) => {
    const chunks = []
    req.on('data', (chunk) => chunks.push(chunk))
    req.on('end', () => {
      const bodyText = Buffer.concat(chunks).toString('utf8')
      let body
      try { body = JSON.parse(bodyText) } catch { body = undefined }
      const allText = JSON.stringify(body ?? {})
      const isOpenCode = allText.includes('M3A_OPENCODE_MOCK')
      const isNative = allText.includes('DSH_NATIVE_MOCK')
      const authHeader = String(req.headers.authorization ?? '')
      const apiKey = String(req.headers['x-api-key'] ?? '')
      const credentialMatchesFake = apiKey === FAKE_SECRET || authHeader === `Bearer ${FAKE_SECRET}`
      requests.push({
        method: req.method,
        url: req.url,
        model: body?.model,
        stream: body?.stream,
        promptKind: isOpenCode ? 'opencode' : isNative ? 'native' : 'other',
        credentialMatchesFake,
        authHeaderNames: Object.keys(req.headers).filter((name) => /key|auth/i.test(name)),
        maxTokens: body?.max_tokens,
      })
      if (!String(req.url).endsWith('/messages')) {
        res.writeHead(404, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: { type: 'not_found_error', message: 'unsupported path' } }))
        return
      }
      const text = isOpenCode ? 'LOCAL_MOCK_OK' : isNative ? 'DSH_NATIVE_MOCK_OK' : 'MOCK_OK'
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' })
      const ev = (event, data) => res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`)
      ev('message_start', { type: 'message_start', message: { id: 'msg_m3a_mock', type: 'message', role: 'assistant', model: body?.model ?? 'deepseek-flash', content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 8, output_tokens: 1 } } })
      ev('content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } })
      ev('content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } })
      ev('content_block_stop', { type: 'content_block_stop', index: 0 })
      ev('message_delta', { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: text.length } })
      ev('message_stop', { type: 'message_stop' })
      res.end()
    })
  })
  return new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      resolve({
        port: server.address().port,
        requests,
        close: () => new Promise((done) => { server.close(() => done()); server.closeAllConnections?.() }),
      })
    })
  })
}

function probeChecks(prefix, report, options) {
  const launch = report.launch ?? {}
  const result = report.result ?? {}
  const model = report.modelStatus?.config
  const runtime = report.runtime
  check(`${prefix}.probe-report-ok`, report.ok === true, report.error)
  check(`${prefix}.model-available`, report.modelStatus?.available === true)
  check(`${prefix}.model-from-dsh-deepseek`, model?.providerId === 'deepseek-official' && model?.modelId === 'deepseek-flash' && model?.providerId !== 'm1-ping', model)
  check(`${prefix}.model-endpoint`, model?.endpoint === options.expectedEndpoint, { actual: model?.endpoint, expected: options.expectedEndpoint })
  check(`${prefix}.model-credential-ref`, model?.credentials?.secretRef === 'DEEPSEEK_API_KEY' && model?.credentials?.configured === true && model?.credentials?.source === 'dsh', model?.credentials)
  check(`${prefix}.opencode-cli-detected`, runtime?.cli?.installed === true && runtime?.version === '2.6.7' && path.resolve(runtime?.cli?.executablePath ?? '') === path.resolve(OPENCODE_EXE), { version: runtime?.version, path: runtime?.cli?.executablePath })
  check(`${prefix}.adapter-version-verified`, runtime?.model?.compatibility?.compatible === true && runtime?.model?.compatibility?.adapterVerified === true, runtime?.model?.compatibility)
  check(`${prefix}.adapter-model-ref`, launch.modelRef === 'dsh-deepseek-official/deepseek-flash', launch.modelRef)
  check(`${prefix}.adapter-config-baseurl`, launch.opencodeConfig?.providers?.['dsh-deepseek-official']?.settings?.baseURL === options.expectedEndpoint, launch.opencodeConfig?.providers?.['dsh-deepseek-official']?.settings?.baseURL)
  check(`${prefix}.adapter-config-package`, launch.opencodeConfig?.providers?.['dsh-deepseek-official']?.package === '@opencode/ai/providers/anthropic-compatible')
  check(`${prefix}.adapter-config-env-list`, JSON.stringify(launch.opencodeConfig?.providers?.['dsh-deepseek-official']?.env) === JSON.stringify(['DSH_RUNTIME_MODEL_KEY']))
  check(`${prefix}.secret-not-in-config`, launch.configFileContainsSecret === false && launch.generatedConfigContainsSecret === false)
  check(`${prefix}.secret-injected-only-env`, launch.hasSecretEnv === true && launch.secretEnvLength > 0 && launch.parentSecretNameLeakedIntoEnv === false, { hasSecretEnv: launch.hasSecretEnv, length: launch.secretEnvLength, leakedName: launch.parentSecretNameLeakedIntoEnv })
  check(`${prefix}.isolated-env-dirs`, launch.isolatedDirs?.configDirExists === true && launch.isolatedDirs?.dataDirExists === true && launch.isolatedDirs?.dbParentIsTemp === true, launch.isolatedDirs)
  check(`${prefix}.isolated-env-keys`, ['OPENCODE_CONFIG', 'OPENCODE_CONFIG_CONTENT', 'OPENCODE_CONFIG_DIR', 'OPENCODE_DB', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_CACHE_HOME', 'XDG_STATE_HOME'].every((key) => launch.envKeys?.includes(key)), launch.envKeys)
  check(`${prefix}.opencode-exit-zero`, result.ok === true && result.exitCode === 0 && result.timedOut === false, { ok: result.ok, code: result.exitCode, timedOut: result.timedOut, stderr: result.stderr })
  check(`${prefix}.opencode-stream-events`, result.eventTypes?.includes('step_start') && result.eventTypes?.includes('text') && result.eventTypes?.includes('step_finish') && result.eventCount >= 3, { types: result.eventTypes, count: result.eventCount })
  check(`${prefix}.opencode-session-id`, Array.isArray(result.sessionIds) && result.sessionIds.some((id) => String(id).startsWith('ses_')), result.sessionIds)
  check(`${prefix}.opencode-text`, result.text === options.expectedText, { actual: result.text, expected: options.expectedText })
  check(`${prefix}.opencode-step-finish-stop`, JSON.stringify(result.stepFinishReasons) === JSON.stringify(['stop']), result.stepFinishReasons)
  check(`${prefix}.secret-not-in-output`, result.stdoutContainsSecret === false && result.stderrContainsSecret === false)
  check(`${prefix}.temp-config-cleaned`, report.cleanup?.tempDirExistsAfterExit === false, report.cleanup)
  check(`${prefix}.report-has-no-secret`, !secretsToRedact.some((secret) => JSON.stringify(report).includes(secret)))
}

function makeCleanupModel(endpoint) {
  return {
    version: 1,
    providerId: 'deepseek-official',
    modelId: 'deepseek-flash',
    endpoint,
    credentials: { source: 'dsh', secretRef: 'DEEPSEEK_API_KEY', configured: true },
    parameters: {},
    source: { configId: 'm3a-cleanup', revision: 'r1' },
    metadata: { modelName: 'DeepSeek-Flash', providerName: 'DeepSeek API' },
  }
}

async function runCleanupChecks() {
  const root = fs.mkdtempSync(path.join(M3_ROOT, 'cleanup-'))
  const launcher = new RuntimeLauncher({ tempRoot: path.join(root, 'launch'), platform: process.platform, env: process.env })
  // TCP server that accepts but never responds: guarantees OpenCode waits until timeout/kill.
  const sockets = new Set()
  const hang = net.createServer((socket) => {
    sockets.add(socket)
    socket.on('error', () => { /* killed client resets connection */ })
    socket.on('close', () => sockets.delete(socket))
  })
  await new Promise((resolve) => hang.listen(0, '127.0.0.1', resolve))
  const hangPort = hang.address().port
  const cleanupReport = { abnormalExit: {}, timeout: {}, activeDispose: {} }
  try {
    // 1) Abnormal exit: invalid model reference should make OpenCode exit non-zero; temp dir still cleaned.
    const badSpec = launcher.prepareLaunch({
      runtimeId: 'opencode',
      executable: OPENCODE_EXE,
      adapter: openCodeModelAdapter,
      modelConfig: makeCleanupModel(`http://127.0.0.1:${hangPort}/anthropic`),
      secretValue: FAKE_SECRET,
      runtimeConfig: {},
      extraArgs: ['run', '--standalone', '--format', 'json', '--model', 'no-such-provider/no-such-model', '--auto', 'hello'],
      env: process.env,
      runtimeVersion: '2.6.7',
    })
    const badResult = await launcher.runOnce(badSpec, { timeoutMs: 20000 })
    cleanupReport.abnormalExit = {
      ok: badResult.ok,
      exitCode: badResult.code,
      timedOut: badResult.timedOut,
      tempCleaned: !fs.existsSync(badSpec.tempDir),
      secretInOutput: String(badResult.stdout).includes(FAKE_SECRET) || String(badResult.stderr).includes(FAKE_SECRET),
    }
    check('cleanup.abnormal-exit-cleans-temp', badResult.ok === false && badResult.timedOut === false && cleanupReport.abnormalExit.tempCleaned === true && cleanupReport.abnormalExit.secretInOutput === false, cleanupReport.abnormalExit)

    // 2) Timeout: hanging endpoint, launcher timeout kills process tree and cleans temp dir.
    const timeoutSpec = launcher.prepareLaunch({
      runtimeId: 'opencode',
      executable: OPENCODE_EXE,
      adapter: openCodeModelAdapter,
      modelConfig: makeCleanupModel(`http://127.0.0.1:${hangPort}/anthropic`),
      secretValue: FAKE_SECRET,
      runtimeConfig: {},
      extraArgs: ['run', '--standalone', '--format', 'json', '--auto', 'hello'],
      env: process.env,
      runtimeVersion: '2.6.7',
    })
    const timeoutResult = await launcher.runOnce(timeoutSpec, { timeoutMs: 1500 })
    cleanupReport.timeout = {
      ok: timeoutResult.ok,
      timedOut: timeoutResult.timedOut,
      tempCleaned: !fs.existsSync(timeoutSpec.tempDir),
      activeCount: launcher.active.size,
      secretInOutput: String(timeoutResult.stdout).includes(FAKE_SECRET) || String(timeoutResult.stderr).includes(FAKE_SECRET),
    }
    check('cleanup.timeout-kills-and-cleans', timeoutResult.timedOut === true && cleanupReport.timeout.tempCleaned === true && launcher.active.size === 0 && cleanupReport.timeout.secretInOutput === false, cleanupReport.timeout)

    // 3) Active dispose: stop while OpenCode is waiting, temp dir cleaned, active handles empty.
    const disposeSpec = launcher.prepareLaunch({
      runtimeId: 'opencode',
      executable: OPENCODE_EXE,
      adapter: openCodeModelAdapter,
      modelConfig: makeCleanupModel(`http://127.0.0.1:${hangPort}/anthropic`),
      secretValue: FAKE_SECRET,
      runtimeConfig: {},
      extraArgs: ['run', '--standalone', '--format', 'json', '--auto', 'hello'],
      env: process.env,
      runtimeVersion: '2.6.7',
    })
    const handle = launcher.launch(disposeSpec, { timeoutMs: 30000, stdin: 'ignore' })
    await new Promise((resolve) => setTimeout(resolve, 500))
    const disposeTempDir = disposeSpec.tempDir
    launcher.dispose()
    const disposeResult = await Promise.race([
      handle.exited,
      new Promise((resolve) => setTimeout(() => resolve({ ok: false, timedOut: false, error: { code: 'DISPOSE_WAIT_TIMEOUT' } }), 5000)),
    ])
    cleanupReport.activeDispose = {
      ok: disposeResult.ok,
      tempCleaned: !fs.existsSync(disposeTempDir),
      activeCount: launcher.active.size,
      stopped: handle.stopped,
      errorCode: disposeResult.error?.code,
    }
    check('cleanup.active-dispose-kills-and-cleans', disposeResult.ok === false && cleanupReport.activeDispose.tempCleaned === true && launcher.active.size === 0, cleanupReport.activeDispose)
  } finally {
    launcher.dispose()
    for (const socket of sockets) socket.destroy()
    await new Promise((resolve) => hang.close(() => resolve()))
    try { await Promise.race([new Promise((r) => setTimeout(r, 500))]) } catch { /* ignore */ }
    fs.rmSync(root, { recursive: true, force: true })
  }
  return cleanupReport
}

async function main() {
  fs.mkdirSync(LOGS_DIR, { recursive: true })
  if (!fs.existsSync(OPENCODE_EXE)) throw new Error(`OpenCode executable not found: ${OPENCODE_EXE}`)

  const realKey = await loadRealDeepSeekKey()
  if (realKey) secretsToRedact.push(realKey)
  secretsToRedact.push(FAKE_SECRET)
  const summary = { experiment: 'm3-a-opencode-runtime', generatedAt: new Date().toISOString(), opencode: { path: OPENCODE_EXE }, modes: {}, checks, ok: false }

  /* ---------------- Mode 1: real DeepSeek via independent Profile ---------------- */
  if (realKey) {
    const profileName = 'm3a-opencode-real'
    const { workDir } = prepareProfile(profileName)
    const reportPath = path.join(LOGS_DIR, 'probe-real.json')
    fs.rmSync(reportPath, { force: true })
    const probeWork = path.join(workDir, 'opencode-work')
    const run = await runDsh(profileName, ['--profile', profileName, '--json', 'Reply with just: DSH_NATIVE_OK'], 'real-run', {
      DEEPSEEK_API_KEY: realKey,
      M3A_MODE: 'real',
      M3A_REPORT_PATH: reportPath,
      M3A_WORK_DIR: probeWork,
      M3A_PROMPT: OPENCODE_PROMPT_REAL,
      M3A_OPENCODE_PATH: OPENCODE_EXE,
    })
    const events = parseJsonLines(run.stdout)
    const final = events.find((event) => event.type === 'final')
    const report = fs.existsSync(reportPath) ? JSON.parse(fs.readFileSync(reportPath, 'utf8')) : undefined
    summary.modes.real = {
      profile: profileName,
      exitCode: run.status,
      headlessFinal: final ? { sessionId: final.sessionId, reason: final.reason, text: final.text } : undefined,
      probe: report,
    }
    check('real.dsh-cli-exit-zero', run.status === 0, { status: run.status, stderr: run.safeStderr.split(/\r?\n/).slice(-3) })
    check('real.dsh-headless-real-model', final?.reason?.kind === 'completed' && typeof final?.text === 'string' && final.text.includes('DSH_NATIVE_OK'), final)
    check('real.no-dock-or-probe-error', !/m3a-opencode-probe.*(error|failed)|agentRuntimeManagement.*error/i.test(run.stderr), run.safeStderr.split(/\r?\n/).slice(-3))
    if (report) {
      probeChecks('real', report, {
        expectedEndpoint: 'https://api.deepseek.com/anthropic',
        expectedText: 'M3A_OK',
      })
    } else {
      check('real.probe-report-written', false)
    }
  } else {
    summary.modes.real = { skipped: true, reason: 'DEEPSEEK_API_KEY not found in ~/.dsh/.credentials.yaml (or M3A_USE_REAL_KEY=0)' }
    check('real.probe-report-written', false, 'skipped: no real DEEPSEEK_API_KEY available')
  }

  /* ---------------- Mode 2: local Anthropic-compatible mock endpoint ---------------- */
  const mock = await createAnthropicMockServer()
  try {
    const mockBaseURL = `http://127.0.0.1:${mock.port}/anthropic`
    const profileName = 'm3a-opencode-mock'
    const { workDir } = prepareProfile(profileName, { mockBaseURL })
    const reportPath = path.join(LOGS_DIR, 'probe-mock.json')
    fs.rmSync(reportPath, { force: true })
    const probeWork = path.join(workDir, 'opencode-work')
    const run = await runDsh(profileName, ['--profile', profileName, '--json', 'Reply with just: DSH_NATIVE_MOCK'], 'mock-run', {
      DEEPSEEK_API_KEY: FAKE_SECRET,
      M3A_MODE: 'mock',
      M3A_REPORT_PATH: reportPath,
      M3A_WORK_DIR: probeWork,
      M3A_PROMPT: OPENCODE_PROMPT_MOCK,
      M3A_OPENCODE_PATH: OPENCODE_EXE,
    })
    const events = parseJsonLines(run.stdout)
    const final = events.find((event) => event.type === 'final')
    const requests = [...mock.requests]
    fs.writeFileSync(path.join(LOGS_DIR, 'mock-requests.json'), JSON.stringify(requests, null, 2) + '\n')
    const report = fs.existsSync(reportPath) ? JSON.parse(fs.readFileSync(reportPath, 'utf8')) : undefined
    summary.modes.mock = {
      profile: profileName,
      mockBaseURL,
      exitCode: run.status,
      headlessFinal: final ? { sessionId: final.sessionId, reason: final.reason, text: final.text } : undefined,
      requests,
      probe: report,
    }
    check('mock.dsh-cli-exit-zero', run.status === 0, { status: run.status, stderr: run.safeStderr.split(/\r?\n/).slice(-3) })
    check('mock.dsh-headless-hits-mock', final?.reason?.kind === 'completed' && final?.text === 'DSH_NATIVE_MOCK_OK', final)
    check('mock.no-dock-or-probe-error', !/m3a-opencode-probe.*(error|failed)|agentRuntimeManagement.*error/i.test(run.stderr), run.safeStderr.split(/\r?\n/).slice(-3))
    if (report) {
      probeChecks('mock', report, {
        expectedEndpoint: mockBaseURL,
        expectedText: 'LOCAL_MOCK_OK',
      })
    } else {
      check('mock.probe-report-written', false)
    }
    const opencodeRequests = requests.filter((request) => request.promptKind === 'opencode')
    check('mock.opencode-request-received', opencodeRequests.length >= 1, requests)
    check(
      'mock.opencode-request-endpoint-and-model',
      opencodeRequests.some((request) =>
        request.method === 'POST'
        && String(request.url).startsWith('/anthropic/')
        && String(request.url).endsWith('/messages')
        && request.model === 'deepseek-flash'
        && request.credentialMatchesFake === true
        && request.stream === true),
      opencodeRequests,
    )
    check('mock.opencode-request-uses-dsh-credential', opencodeRequests.every((request) => request.credentialMatchesFake === true), opencodeRequests.map((request) => ({ url: request.url, credentialMatchesFake: request.credentialMatchesFake, authHeaderNames: request.authHeaderNames })))
    check('mock.native-request-received', requests.some((request) => request.promptKind === 'native' && request.credentialMatchesFake === true), requests.map((request) => ({ kind: request.promptKind, url: request.url })))
  } finally {
    await mock.close()
  }

  /* ---------------- Mode 3: real CLI abnormal/timeout/dispose cleanup ---------------- */
  summary.modes.cleanup = await runCleanupChecks()

  summary.checks = checks
  summary.ok = checks.every((c) => c.ok)
  fs.writeFileSync(path.join(LOGS_DIR, 'm3a-report.json'), JSON.stringify(safe(summary), null, 2) + '\n')
  const lines = [
    'M3-A OpenCode Runtime real-machine verification',
    `generated: ${summary.generatedAt}`,
    `opencode: ${OPENCODE_EXE}`,
    `real key available: ${Boolean(realKey)}`,
    '',
    ...checks.map((c) => `${c.ok ? 'ok  ' : 'FAIL'} ${c.id}${c.ok || c.detail === undefined ? '' : ` — ${JSON.stringify(c.detail)}`}`),
    '',
    `TOTAL: ${summary.ok ? 'PASS' : 'FAIL'} — ${checks.filter((c) => c.ok).length}/${checks.length} checks`,
  ]
  fs.writeFileSync(path.join(LOGS_DIR, 'm3a-report.txt'), redact(lines.join('\n')) + '\n')
  console.log(lines.at(-1))
  process.exitCode = summary.ok ? 0 : 1
}

await main().catch((error) => {
  console.error(redact(error?.stack ?? String(error)))
  process.exitCode = 1
})
