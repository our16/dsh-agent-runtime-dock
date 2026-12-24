/**
 * M2 real independent Profile verification.
 *
 * Boots a temporary DSH_HOME/profile (`m2-dock-test`) with dsh-base +
 * dsh-headless + dsh-agent-runtime-dock + the test-only `m2-profile-probe`
 * plugin. The probe plugin exercises the Management API and Console API inside
 * the real DSH process and writes a sanitized report; the headless CLI also
 * completes a mock-model task through the M1 Native Driver.
 */

import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const REPO_PACKAGE = path.resolve(HERE, '..', '..')
const MOCK_LLM = path.resolve(REPO_PACKAGE, 'experiments', 'm1-d', 'fixtures', 'm1-mock-llm')
const PROBE_PACKAGE = path.join(HERE, 'fixtures', 'm2-profile-probe')
const DSH_HOME = process.env.M2_DSH_HOME ?? path.join(os.tmpdir(), 'opencode', 'm2-dsh-home')
const PROFILE_NAME = 'm2-dock-test'
const PROFILE_DIR = path.join(DSH_HOME, 'profiles', PROFILE_NAME)
const WORK_DIR = path.join(DSH_HOME, 'work')
const SESSIONS_DIR = path.join(DSH_HOME, 'sessions')
const LOGS_DIR = path.join(HERE, 'logs')
const REPORT_PATH = path.join(LOGS_DIR, 'm2-profile-probe-report.json')
const TOKEN = 'm2-profile-token'
const DSH_CMD = process.env.DSH_CMD ?? path.join(process.env.LOCALAPPDATA ?? path.join(os.homedir(), 'AppData', 'Local'), 'Programs', 'DeepSeek Harness', 'resources', 'runtime', 'cli', 'bin', 'dsh.cmd')

const checks = []
const check = (id, ok, detail) => {
  checks.push({ id, ok: Boolean(ok), ...(detail === undefined ? {} : { detail }) })
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${id}${ok || detail === undefined ? '' : ` — ${JSON.stringify(detail)}`}`)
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

function prepareProfile() {
  fs.mkdirSync(PROFILE_DIR, { recursive: true })
  fs.mkdirSync(WORK_DIR, { recursive: true })
  fs.mkdirSync(LOGS_DIR, { recursive: true })
  const manifest = {
    name: `dsh-profile-${PROFILE_NAME}`,
    private: true,
    dependencies: {
      'dsh-agent-runtime-dock': `link:${REPO_PACKAGE.replace(/\\/g, '/')}`,
      'm1-mock-llm': `link:${MOCK_LLM.replace(/\\/g, '/')}`,
      'm2-profile-probe': `link:${PROBE_PACKAGE.replace(/\\/g, '/')}`,
    },
    dsh: { profile: { bundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-headless', 'dsh-agent-runtime-dock'] } },
  }
  fs.writeFileSync(path.join(PROFILE_DIR, 'package.json'), JSON.stringify(manifest, null, 2) + '\n')
  fs.writeFileSync(path.join(PROFILE_DIR, 'cordis.patch.yml'), [
    '# M2 independent test profile user layer (temporary DSH_HOME only).',
    '- id: agent-default-model',
    '  config:',
    '    provider: m1-ping',
    '    model: ping',
    '',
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
    '        enabled: true',
    '        host: 127.0.0.1',
    '        port: 0',
    `        token: ${TOKEN}`,
    '',
    '- insert:',
    '    - id: m1-mock-llm',
    '      name: m1-mock-llm',
    '      config:',
    '        reply: pong from m1 mock',
    '    - id: m2-profile-probe',
    '      name: m2-profile-probe',
    '',
  ].join('\n'))
  if (!fs.existsSync(path.join(PROFILE_DIR, 'cordis.yml'))) fs.writeFileSync(path.join(PROFILE_DIR, 'cordis.yml'), '[]\n')
  if (!fs.existsSync(path.join(PROFILE_DIR, 'pnpm-workspace.yaml'))) {
    fs.writeFileSync(path.join(PROFILE_DIR, 'pnpm-workspace.yaml'), 'packages:\n  - .\nnodeLinker: hoisted\nautoInstallPeers: false\n')
  }
  ensureJunction(path.join(PROFILE_DIR, 'node_modules', 'dsh-agent-runtime-dock'), REPO_PACKAGE)
  ensureJunction(path.join(PROFILE_DIR, 'node_modules', 'm1-mock-llm'), MOCK_LLM)
  ensureJunction(path.join(PROFILE_DIR, 'node_modules', 'm2-profile-probe'), PROBE_PACKAGE)
  fs.rmSync(SESSIONS_DIR, { recursive: true, force: true })
  for (const entry of fs.readdirSync(WORK_DIR)) fs.rmSync(path.join(WORK_DIR, entry), { recursive: true, force: true })
  fs.rmSync(REPORT_PATH, { force: true })
}

function resolveLauncher() {
  const runtimeDir = path.resolve(path.dirname(DSH_CMD), '..', '..')
  const appRoot = path.resolve(runtimeDir, '..', '..')
  return {
    exe: path.join(appRoot, 'DeepSeek Harness.exe'),
    cliJs: path.join(runtimeDir, '..', 'app.asar', 'dsh', 'node_modules', '@deepseek-ai', 'dsh-desktop-host', 'lib', 'cli.js'),
  }
}

function runDsh(args, label) {
  const { exe, cliJs } = resolveLauncher()
  const result = spawnSync(exe, ['--expose-internals', cliJs, ...args], {
    cwd: WORK_DIR,
    env: { ...process.env, DSH_HOME, ELECTRON_RUN_AS_NODE: '1', M2_REPORT_PATH: REPORT_PATH, M2_PROBE_TOKEN: TOKEN },
    encoding: 'utf8',
    timeout: 180000,
    windowsHide: true,
  })
  fs.writeFileSync(path.join(LOGS_DIR, `${label}.stdout.txt`), result.stdout ?? '')
  fs.writeFileSync(path.join(LOGS_DIR, `${label}.stderr.txt`), result.stderr ?? '')
  return { status: result.status, stdout: result.stdout ?? '', stderr: result.stderr ?? '' }
}

async function main() {
  prepareProfile()
  const dump = runDsh(['--profile', PROFILE_NAME, '--dump-config'], 'dump-config')
  check('dump-config.exit-zero', dump.status === 0, dump.status)
  check('dump-config.management-console-enabled', /id: agent-runtime-dock/.test(dump.stdout) && /console:/.test(dump.stdout) && /token: m2-profile-token/.test(dump.stdout))
  check('dump-config.probe-row', /id: m2-profile-probe/.test(dump.stdout) && /name: m2-profile-probe/.test(dump.stdout))

  const run = runDsh(['--profile', PROFILE_NAME, '--json', 'say ping'], 'run')
  const events = []
  for (const line of run.stdout.split(/\r?\n/)) {
    if (line.trim().startsWith('{')) { try { events.push(JSON.parse(line)) } catch { /* ignore */ } }
  }
  const final = events.find((e) => e.type === 'final')
  check('run.exit-zero', run.status === 0, run.status)
  check('run.headless-native-reply', final?.text === 'pong from m1 mock' && final?.reason?.kind === 'completed', final)
  check('run.no-dock-or-probe-error', !/agent-runtime-dock.*(error|failed)|m2-profile-probe.*(error|failed)/i.test(run.stderr), run.stderr.split(/\r?\n/).slice(-3))

  const reportExists = fs.existsSync(REPORT_PATH)
  check('probe.report-written', reportExists, REPORT_PATH)
  const report = reportExists ? JSON.parse(fs.readFileSync(REPORT_PATH, 'utf8')) : { ok: false }
  check('probe.ok', report.ok === true, report.error)
  const byId = Object.fromEntries((report.runtimes ?? []).map((r) => [r.id, r]))
  check('probe.three-runtimes', report.summary?.runtimes === 3 && (report.runtimes ?? []).length === 3, report.summary)
  check('probe.claude-detected-from-real-profile', byId['claude-code']?.executablePath !== undefined && typeof byId['claude-code']?.version === 'string', byId['claude-code'])
  check(
    'probe.claude-not-falsely-ready',
    byId['claude-code']?.status === 'model_incompatible'
      && byId['claude-code']?.ready === false
      && byId['claude-code']?.authentication?.status === 'unknown'
      && byId['claude-code']?.modelCompatibility?.reasons?.some((r) => r.code === 'CHECK_ENDPOINT')
      && byId['claude-code']?.modelCompatibility?.reasons?.some((r) => r.code === 'CHECK_CREDENTIAL'),
    byId['claude-code'],
  )
  check('probe.model-read-from-dsh', report.model?.available === true && report.model?.config?.providerId === 'm1-ping' && report.model?.config?.modelId === 'ping', report.model?.config)
  check('probe.model-fails-closed-without-endpoint-credentials', report.model?.runtimeCompatibility?.['claude-code']?.compatible === false, report.model?.runtimeCompatibility?.['claude-code'])
  check('probe.console-authorized', report.consoleHttp?.authorizedStatus === 200, report.consoleHttp)
  check('probe.console-unauthorized-401', report.consoleHttp?.unauthorizedStatus === 401, report.consoleHttp)
  check('probe.console-detail-claude', report.consoleHttp?.detailStatus === 200, report.consoleHttp)
  check('probe.console-no-secret-leak', report.consoleHttp?.authorizedLeaksSecret === false)

  const summary = {
    experiment: 'm2-profile',
    generatedAt: new Date().toISOString(),
    dshHome: DSH_HOME,
    profile: PROFILE_NAME,
    checks,
    ok: checks.every((c) => c.ok),
  }
  fs.writeFileSync(path.join(LOGS_DIR, 'm2-profile-report.json'), JSON.stringify(summary, null, 2) + '\n')
  const lines = [
    'M2 independent Profile verification',
    `generated: ${summary.generatedAt}`,
    `DSH_HOME: ${DSH_HOME}`,
    `profile: ${PROFILE_NAME}`,
    '',
    ...checks.map((c) => `${c.ok ? 'ok  ' : 'FAIL'} ${c.id}${c.ok || c.detail === undefined ? '' : ` — ${JSON.stringify(c.detail)}`}`),
    '',
    `TOTAL: ${summary.ok ? 'PASS' : 'FAIL'} — ${checks.filter((c) => c.ok).length}/${checks.length} checks`,
  ]
  fs.writeFileSync(path.join(LOGS_DIR, 'm2-profile-report.txt'), lines.join('\n') + '\n')
  console.log(lines.at(-1))
  process.exitCode = summary.ok ? 0 : 1
}

await main().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
