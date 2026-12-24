/**
 * M3-B1 — real DSH CLI Profile verification for ExternalAgentFacade + OpenCode Driver.
 * Uses a local Anthropic-compatible mock endpoint and a fake credential; never
 * touches the production profile or makes real external API calls.
 */
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import http from 'node:http'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const REPO_PACKAGE = path.resolve(HERE, '..', '..')
const PROBE_PACKAGE = path.join(HERE, 'fixtures', 'm3b1-opencode-probe')
const M3_ROOT = process.env.M3B1_ROOT ?? path.join(os.tmpdir(), 'opencode', 'm3-opencode')
const OPENCODE_EXE = process.env.M3B1_OPENCODE_PATH ?? path.join(M3_ROOT, 'cli', 'bin', 'opencode.exe')
const DSH_HOME = path.join(M3_ROOT, 'm3b1-dsh-home')
const LOGS_DIR = path.join(HERE, 'logs')
const DSH_CMD = process.env.DSH_CMD ?? path.join(process.env.LOCALAPPDATA ?? path.join(os.homedir(), 'AppData', 'Local'), 'Programs', 'DeepSeek Harness', 'resources', 'runtime', 'cli', 'bin', 'dsh.cmd')
const FAKE_SECRET = 'sk-m3b1-local-mock-secret-1234567890'

const checks = []
const check = (id, ok, detail) => {
  checks.push({ id, ok: Boolean(ok), ...(detail === undefined ? {} : { detail }) })
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${id}${ok || detail === undefined ? '' : ' — ' + JSON.stringify(detail)}`)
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

function prepareProfile(profileName, mockBaseURL) {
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
      'm3b1-opencode-probe': `link:${PROBE_PACKAGE.replace(/\\/g, '/')}`,
    },
    dsh: { profile: { bundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-headless', 'dsh-agent-runtime-dock'] } },
  }
  fs.writeFileSync(path.join(profileDir, 'package.json'), JSON.stringify(manifest, null, 2) + '\n')
  const patch = [
    '# M3-B1 temporary test profile (never production).',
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
    '- id: llm-deepseek',
    '  config:',
    `    baseURL: '${mockBaseURL}'`,
    '',
    '- insert:',
    '    - id: m3b1-opencode-probe',
    '      name: m3b1-opencode-probe',
  ].join('\n')
  fs.writeFileSync(path.join(profileDir, 'cordis.patch.yml'), patch + '\n')
  fs.writeFileSync(path.join(profileDir, 'cordis.yml'), '[]\n')
  fs.writeFileSync(path.join(profileDir, 'pnpm-workspace.yaml'), 'packages:\n  - .\nnodeLinker: hoisted\nautoInstallPeers: false\n')
  ensureJunction(path.join(profileDir, 'node_modules', 'dsh-agent-runtime-dock'), REPO_PACKAGE)
  ensureJunction(path.join(profileDir, 'node_modules', 'm3b1-opencode-probe'), PROBE_PACKAGE)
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
    const timer = setTimeout(() => { timedOut = true; try { child.kill() } catch {} }, 180000)
    child.stdout.on('data', (c) => { stdout += c.toString() })
    child.stderr.on('data', (c) => { stderr += c.toString() })
    child.on('close', (code, signal) => {
      clearTimeout(timer)
      const safe = (s) => s.split(FAKE_SECRET).join('[REDACTED]')
      fs.writeFileSync(path.join(LOGS_DIR, `${label}.stdout.txt`), safe(stdout))
      fs.writeFileSync(path.join(LOGS_DIR, `${label}.stderr.txt`), safe(stderr))
      resolve({ status: code, signal: signal ?? (timedOut ? 'TIMEOUT' : undefined), stdout, stderr })
    })
  })
}

function createMockLlm() {
  const requests = []
  const server = http.createServer((req, res) => {
    const chunks = []
    req.on('data', (c) => chunks.push(c))
    req.on('end', () => {
      let body
      try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')) } catch { body = {} }
      const prompt = (Array.isArray(body?.messages) ? body.messages : []).map((m) => typeof m.content === 'string' ? m.content : JSON.stringify(m.content)).join(' ')
      const isOpenCode = prompt.includes('M3B1_REAL_PROFILE')
      const text = isOpenCode ? 'M3B1_OPENCODE_OK' : 'M3B1_NATIVE_OK'
      requests.push({
        method: req.method, url: req.url, model: body?.model,
        stream: body?.stream, kind: isOpenCode ? 'opencode' : 'native',
        credentialMatchesFake: String(req.headers['x-api-key'] ?? '') === FAKE_SECRET || String(req.headers.authorization ?? '') === 'Bearer ' + FAKE_SECRET,
      })
      if (!String(req.url).endsWith('/messages')) { res.writeHead(404); res.end('{}'); return }
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' })
      const ev = (event, data) => res.write('event: ' + event + '\ndata: ' + JSON.stringify(data) + '\n\n')
      ev('message_start', { type: 'message_start', message: { id: 'msg_m3b1', type: 'message', role: 'assistant', model: body?.model ?? 'deepseek-flash', content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } } })
      ev('content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } })
      ev('content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } })
      ev('content_block_stop', { type: 'content_block_stop', index: 0 })
      ev('message_delta', { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 3 } })
      ev('message_stop', { type: 'message_stop' })
      res.end()
    })
  })
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({
    port: server.address().port, url: 'http://127.0.0.1:' + server.address().port + '/anthropic', requests,
    close: () => new Promise((done) => { server.close(() => done()); server.closeAllConnections?.() }),
  })))
}

async function main() {
  fs.mkdirSync(LOGS_DIR, { recursive: true })
  if (!fs.existsSync(OPENCODE_EXE)) throw new Error('OpenCode executable not found: ' + OPENCODE_EXE)
  const mock = await createMockLlm()
  const profileName = 'm3b1-opencode-real'
  const { workDir } = prepareProfile(profileName, mock.url)
  const reportPath = path.join(LOGS_DIR, 'probe-real.json')
  fs.rmSync(reportPath, { force: true })
  const run = await runDsh(profileName, ['--profile', profileName, '--json', 'Reply with just: M3B1_NATIVE'], 'real-run', {
    DEEPSEEK_API_KEY: FAKE_SECRET,
    M3B1_REPORT_PATH: reportPath,
    M3B1_WORK_DIR: path.join(workDir, 'opencode-work'),
    M3B1_OPENCODE_PATH: OPENCODE_EXE,
  })
  const report = fs.existsSync(reportPath) ? JSON.parse(fs.readFileSync(reportPath, 'utf8')) : undefined
  const final = String(run.stdout).split(/\r?\n/).filter((l) => l.trim().startsWith('{')).map((l) => { try { return JSON.parse(l) } catch { return undefined } }).find((e) => e?.type === 'final')
  check('real.dsh-cli-exit-zero', run.status === 0, { status: run.status, stderr: run.stderr.split(/\r?\n/).slice(-3) })
  check('real.native-loop-unaffected', final?.reason?.kind === 'completed' && final?.text === 'M3B1_NATIVE_OK', final)
  check('real.probe-report-written', Boolean(report), report?.error)
  check('real.opencode-driver-registered', report?.drivers?.some((d) => d.id === 'opencode') && report?.defaultDriver === 'native', report?.drivers)
  check('real.opencode-version-verified', report?.detected?.version === '2.6.7' && report?.detected?.adapterVerified === true, report?.detected)
  check('real.explicit-driver-routing', report?.handle?.driverId === 'opencode' && report?.linkRecords?.some((r) => r.driverId === 'opencode' && r.ignorable === true), report?.handle)
  check('real.native-session-linked', typeof report?.handle?.nativeSessionId === 'string' && report.handle.nativeSessionId.startsWith('ses_'), report?.handle?.nativeSessionId)
  check('real.sse-stream-and-transcript', report?.assistantText === 'M3B1_OPENCODE_OK' && report?.statuses?.join(',') === 'running,idle' && report?.turnEnds?.[0]?.kind === 'completed', { assistantText: report?.assistantText, statuses: report?.statuses, eventTypes: report?.eventTypes })
  check('real.runtime-disposed-cleanly', report?.tempDirExistsBeforeDispose === true && report?.tempDirExistsAfterDispose === false)
  check('real.mock-requests-use-dsh-credential', mock.requests.some((r) => r.kind === 'opencode' && r.model === 'deepseek-flash' && r.credentialMatchesFake) && mock.requests.some((r) => r.kind === 'native' && r.credentialMatchesFake), mock.requests.map((r) => ({ kind: r.kind, model: r.model, credentialMatchesFake: r.credentialMatchesFake })))
  check('real.no-dock-or-probe-error', !/agent-runtime-dock.*(Error|failed)|m3b1-opencode-probe.*(Error|failed)/i.test(run.stderr), run.stderr.split(/\r?\n/).slice(-3))
  check('real.no-secret-in-logs', !run.stderr.includes(FAKE_SECRET) && !run.stdout.includes(FAKE_SECRET) && !JSON.stringify(report ?? {}).includes(FAKE_SECRET))
  await mock.close()
  const summary = { experiment: 'm3-b1-opencode-driver', generatedAt: new Date().toISOString(), checks, ok: checks.every((c) => c.ok) }
  fs.writeFileSync(path.join(LOGS_DIR, 'm3b1-report.json'), JSON.stringify(summary, null, 2) + '\n')
  const lines = ['M3-B1 OpenCode Driver real DSH Profile verification', '', ...checks.map((c) => (c.ok ? 'ok   ' : 'FAIL ') + c.id + (c.ok || c.detail === undefined ? '' : ' — ' + JSON.stringify(c.detail))), '', `TOTAL: ${summary.ok ? 'PASS' : 'FAIL'} — ${checks.filter((c) => c.ok).length}/${checks.length} checks`]
  fs.writeFileSync(path.join(LOGS_DIR, 'm3b1-report.txt'), lines.join('\n') + '\n')
  console.log(lines.at(-1))
  process.exitCode = summary.ok ? 0 : 1
}

await main().catch((error) => { console.error(error?.stack ?? String(error)); process.exitCode = 1 })