/**
 * M3-B1.1 — real DSH CLI Profile stability verification (P1 real20 / P2 concurrency).
 * Loads the real DeepSeek credential in memory only, passes it to an isolated
 * temporary DSH child process, and redacts all outputs. Never touches production.
 */
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { pathToFileURL } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const REPO_PACKAGE = path.resolve(HERE, '..', '..')
const PROBE_PACKAGE = path.join(HERE, 'fixtures', 'm3b11-stability-probe')
const M3_ROOT = process.env.M3B11_ROOT ?? path.join(os.tmpdir(), 'opencode', 'm3-opencode')
const OPENCODE_EXE = process.env.M3B11_OPENCODE_PATH ?? path.join(M3_ROOT, 'cli', 'bin', 'opencode.exe')
const DSH_HOME = path.join(M3_ROOT, 'm3b11-dsh-home')
const LOGS_DIR = path.join(HERE, 'logs')
const DSH_CMD = process.env.DSH_CMD ?? path.join(process.env.LOCALAPPDATA ?? path.join(os.homedir(), 'AppData', 'Local'), 'Programs', 'DeepSeek Harness', 'resources', 'runtime', 'cli', 'bin', 'dsh.cmd')
const DSH_YAML = path.join(os.tmpdir(), 'opencode', 'dsh-0.3.0-rc.5-asar', 'dsh', 'node_modules', 'yaml', 'dist', 'index.js')
const CREDENTIAL_FILE = path.join(os.homedir(), '.dsh', '.credentials.yaml')
const MODE = process.env.M3B11_MODE ?? 'real20'

const checks = []
let secrets = []
function redact(text) {
  let out = String(text ?? '')
  for (const secret of secrets) if (typeof secret === 'string' && secret.length >= 4) out = out.split(secret).join('[REDACTED]')
  return out.replace(/\b(sk-[A-Za-z0-9_-]{8,}|Bearer\s+[A-Za-z0-9._~+/=-]{12,})\b/g, '[REDACTED]')
}
function safe(value) { return JSON.parse(redact(JSON.stringify(value ?? null))) }
function check(id, ok, detail) {
  checks.push({ id, ok: Boolean(ok), ...(detail === undefined ? {} : { detail: safe(detail) }) })
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${id}${ok || detail === undefined ? '' : ' — ' + JSON.stringify(safe(detail))}`)
}

async function loadRealKey() {
  if (!fs.existsSync(CREDENTIAL_FILE)) return undefined
  try {
    const { default: YAML } = await import(pathToFileURL(DSH_YAML).href)
    const parsed = YAML.parse(fs.readFileSync(CREDENTIAL_FILE, 'utf8'))
    const value = parsed?.refs?.DEEPSEEK_API_KEY
    return typeof value === 'string' && value.length > 10 ? value : undefined
  } catch { return undefined }
}
function resolveLauncher() {
  const runtimeDir = path.resolve(path.dirname(DSH_CMD), '..', '..')
  const appRoot = path.resolve(runtimeDir, '..', '..')
  return { exe: path.join(appRoot, 'DeepSeek Harness.exe'), cliJs: path.join(runtimeDir, '..', 'app.asar', 'dsh', 'node_modules', '@deepseek-ai', 'dsh-desktop-host', 'lib', 'cli.js') }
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
function prepareProfile(profileName) {
  const profileDir = path.join(DSH_HOME, 'profiles', profileName)
  const workDir = path.join(DSH_HOME, 'work', profileName)
  fs.rmSync(profileDir, { recursive: true, force: true })
  fs.rmSync(path.join(DSH_HOME, 'sessions'), { recursive: true, force: true })
  fs.rmSync(workDir, { recursive: true, force: true })
  fs.mkdirSync(profileDir, { recursive: true })
  fs.mkdirSync(workDir, { recursive: true })
  const manifest = {
    name: 'dsh-profile-' + profileName, private: true,
    dependencies: {
      'dsh-agent-runtime-dock': 'link:' + REPO_PACKAGE.replace(/\\/g, '/'),
      'm3b11-stability-probe': 'link:' + PROBE_PACKAGE.replace(/\\/g, '/'),
    },
    dsh: { profile: { bundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-headless', 'dsh-agent-runtime-dock'] } },
  }
  fs.writeFileSync(path.join(profileDir, 'package.json'), JSON.stringify(manifest, null, 2) + '\n')
  const patch = [
    '# M3-B1.1 isolated temporary profile (never production).',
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
    '',
    '- insert:',
    '    - id: m3b11-stability-probe',
    '      name: m3b11-stability-probe',
  ].join('\n')
  fs.writeFileSync(path.join(profileDir, 'cordis.patch.yml'), patch + '\n')
  fs.writeFileSync(path.join(profileDir, 'cordis.yml'), '[]\n')
  fs.writeFileSync(path.join(profileDir, 'pnpm-workspace.yaml'), 'packages:\n  - .\nnodeLinker: hoisted\nautoInstallPeers: false\n')
  ensureJunction(path.join(profileDir, 'node_modules', 'dsh-agent-runtime-dock'), REPO_PACKAGE)
  ensureJunction(path.join(profileDir, 'node_modules', 'm3b11-stability-probe'), PROBE_PACKAGE)
  return { profileDir, workDir }
}
function runDsh(profileName, args, label, env) {
  const { exe, cliJs } = resolveLauncher()
  return new Promise((resolve) => {
    const child = spawn(exe, ['--expose-internals', cliJs, ...args], {
      cwd: path.join(DSH_HOME, 'work', profileName),
      env: { ...process.env, DSH_HOME, ELECTRON_RUN_AS_NODE: '1', ...env },
      windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
    })
    let stdout = '', stderr = '', timedOut = false
    const timer = setTimeout(() => { timedOut = true; try { child.kill() } catch {} }, 600000)
    child.stdout.on('data', (c) => { stdout += c.toString() })
    child.stderr.on('data', (c) => { stderr += c.toString() })
    child.on('close', (code, signal) => {
      clearTimeout(timer)
      fs.writeFileSync(path.join(LOGS_DIR, label + '.stdout.txt'), redact(stdout))
      fs.writeFileSync(path.join(LOGS_DIR, label + '.stderr.txt'), redact(stderr))
      resolve({ status: code, signal: signal ?? (timedOut ? 'TIMEOUT' : undefined), stdout, stderr })
    })
  })
}

async function main() {
  fs.mkdirSync(LOGS_DIR, { recursive: true })
  if (!fs.existsSync(OPENCODE_EXE)) throw new Error('OpenCode binary missing: ' + OPENCODE_EXE)
  const realKey = await loadRealKey()
  secrets = [realKey].filter(Boolean)
  if (!realKey) throw new Error('real DEEPSEEK_API_KEY not found in ~/.dsh/.credentials.yaml')
  const profileName = 'm3b11-' + MODE
  const { workDir } = prepareProfile(profileName)
  const reportPath = path.join(LOGS_DIR, 'probe-' + MODE + '.json')
  fs.rmSync(reportPath, { force: true })
  const run = await runDsh(profileName, ['--profile', profileName, '--json', 'Reply with just: M3B11_NATIVE_OK'], MODE + '-run', {
    DEEPSEEK_API_KEY: realKey,
    M3B11_MODE: MODE,
    M3B11_REPORT_PATH: reportPath,
    M3B11_WORK_DIR: path.join(workDir, 'opencode-work'),
    M3B11_OPENCODE_PATH: OPENCODE_EXE,
  })
  const report = fs.existsSync(reportPath) ? JSON.parse(fs.readFileSync(reportPath, 'utf8')) : undefined
  const final = String(run.stdout).split(/\r?\n/).filter((l) => l.trim().startsWith('{')).map((l) => { try { return JSON.parse(l) } catch { return undefined } }).find((e) => e?.type === 'final')
  check('cli.exit-zero', run.status === 0, { status: run.status, signal: run.signal, stderr: redact(run.stderr).split(/\r?\n/).slice(-4) })
  check('real.native-loop-works', final?.reason?.kind === 'completed' && final?.text === 'M3B11_NATIVE_OK', final)
  check('probe.report-written', Boolean(report), report?.error)
  check('driver.registered-default-native', report?.defaultDriver === 'native' && report?.drivers?.includes('opencode'), { defaultDriver: report?.defaultDriver, drivers: report?.drivers })
  check('opencode.version-verified', report?.detected?.version === '2.6.7' && report?.detected?.adapterVerified === true, report?.detected)
  check('no-secret-in-logs', !run.stdout.includes(realKey) && !run.stderr.includes(realKey) && !JSON.stringify(report ?? {}).includes(realKey))
  if (MODE === 'real20' && report) {
    report.turns = (report.turns ?? []).map((t) => ({ ...t, prompt: redact(t.prompt), assistantText: redact(t.assistantText) }))
    const turns = report.turns ?? []
    check('real20.turn-count', turns.length === 20, { count: turns.length, rateLimited: report.rateLimited })
    check('real20.no-turn-errors', turns.every((t) => !t.error && !report.rateLimited), turns.filter((t) => t.error))
    const badStructure = turns.filter((t) => t.turnStartCount !== 1 || t.userMessageCount !== 1 || t.assistantMessageCount !== 1 || t.turnEndCount !== 1)
    check('real20.event-structure', turns.length === 20 && badStructure.length === 0, badStructure)
    const badStatus = turns.filter((t) => t.statuses.join(',') !== 'running,idle' || t.agentStatusAfter !== 'idle')
    check('real20.status-transitions', turns.length === 20 && badStatus.length === 0, badStatus.map((t) => ({ index: t.index, statuses: t.statuses, after: t.agentStatusAfter })))
    const badReason = turns.filter((t) => t.turnEndReason?.kind !== 'completed')
    check('real20.turn-end-completed', turns.length === 20 && badReason.length === 0, badReason.map((t) => ({ index: t.index, reason: t.turnEndReason })))
    const badStream = turns.filter((t) => !t.streamFrameTypes.includes('start') || !t.streamFrameTypes.includes('chunk') || !t.streamFrameTypes.includes('end') || t.firstTextDeltaMs === null)
    check('real20.stream-frames-and-latency', turns.length === 20 && badStream.length === 0, badStream.map((t) => ({ index: t.index, frames: t.streamFrameTypes, firstTextDeltaMs: t.firstTextDeltaMs })))
    const markers = turns.map((t) => t.prompt.match(/M3B11_T\d{2}/)?.[0] ?? null)
    const allowedRefs = { 3: ['M3B11_T02'], 4: ['M3B11_T02'], 6: ['M3B11_T05'], 14: ['M3B11_T13'] }
    const crossTalk = []
    for (let i = 0; i < turns.length; i += 1) {
      const allowed = new Set([markers[i], ...(allowedRefs[turns[i].index] ?? [])].filter(Boolean))
      for (let j = 0; j < turns.length; j += 1) {
        if (!markers[j] || allowed.has(markers[j])) continue
        if (turns[i].assistantText.includes(markers[j])) crossTalk.push({ index: turns[i].index, leakedMarker: markers[j], text: turns[i].assistantText.slice(0, 160) })
      }
    }
    check('real20.no-cross-turn-leakage', crossTalk.length === 0, crossTalk)
    const loopMarkers = report.externalSessionLoopMarkers ?? {}
    check('real20.native-loop-no-extra-requests', loopMarkers.requestHeader === 0 && loopMarkers.requestContext === 0 && loopMarkers.systemMessage === 0 && JSON.stringify(loopMarkers.assistantMessageProviders) === JSON.stringify([report.handle?.modelBinding?.providerId ?? 'deepseek-official']), loopMarkers)
    check('real20.temp-cleaned', report.tempDirExistsBeforeDispose === true && report.tempDirExistsAfterDispose === false && report.driverInspectAfterDispose === 0)
  }
  if (MODE === 'concurrency' && report) {
    const p = report.phases ?? {}
    check('conc.separate-runtimes', p.handles?.a?.nativeSessionId !== p.handles?.b?.nativeSessionId && p.handles?.a?.port !== p.handles?.b?.port && p.handles?.a?.tempDir !== p.handles?.b?.tempDir, p.handles)
    check('conc.parallel-no-crosstalk', p.parallel?.a?.assistantText?.includes('ALPHA_OK') && !p.parallel?.a?.assistantText?.includes('M3B11_CONC_B') && p.parallel?.b?.assistantText?.includes('BETA_OK') && !p.parallel?.b?.assistantText?.includes('M3B11_CONC_A'), { a: p.parallel?.a?.assistantText, b: p.parallel?.b?.assistantText })
    check('conc.dispose-a-b-unaffected', p.afterDisposeA?.tempAExists === false && p.afterDisposeA?.bStatus === 'idle' && p.afterDisposeA?.bTurn?.assistantText?.includes('BETA2_OK'), p.afterDisposeA)
    check('conc.cycles-5', Array.isArray(p.cycles) && p.cycles.length === 5 && p.cycles.every((c) => c.tempDirExistsAfterDispose === false && c.activeSessions === 0 && c.turnEndReason?.kind === 'completed'), p.cycles)
    check('conc.temp-cleaned', p.afterDisposeB?.tempBExists === false && p.afterDisposeB?.activeSessions === 0, p.afterDisposeB)
    check('conc.active-sessions-zero', report.phases?.afterDisposeB?.activeSessions === 0)
  }
  const summary = { mode: MODE, generatedAt: new Date().toISOString(), finishedAt: new Date().toISOString(), checks, ok: checks.every((c) => c.ok), report: safe(report) }
  fs.writeFileSync(path.join(LOGS_DIR, MODE + '-report.json'), JSON.stringify(summary, null, 2) + '\n')
  const lines = ['M3-B1.1 ' + MODE, '', ...checks.map((c) => (c.ok ? 'ok   ' : 'FAIL ') + c.id + (c.ok || c.detail === undefined ? '' : ' — ' + JSON.stringify(c.detail))), '', 'TOTAL: ' + (summary.ok ? 'PASS' : 'FAIL') + ' — ' + checks.filter((c) => c.ok).length + '/' + checks.length + ' checks']
  fs.writeFileSync(path.join(LOGS_DIR, MODE + '-report.txt'), lines.join('\n') + '\n')
  console.log(lines.at(-1))
  process.exitCode = summary.ok ? 0 : 1
}

await main().catch((error) => { console.error(redact(error?.stack ?? String(error))); process.exitCode = 1 })