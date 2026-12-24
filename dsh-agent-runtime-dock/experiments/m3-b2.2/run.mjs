/** M3-B2.2.1 — real DSH CLI Profile integration for Input + Interrupt Bridge. */
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const REPO_PACKAGE = path.resolve(HERE, '..', '..')
const PROBE_PACKAGE = path.join(HERE, 'fixtures', 'm3b22-approval-probe')
const M3_ROOT = process.env.M3B22_ROOT ?? path.join(os.tmpdir(), 'opencode', 'm3-opencode')
const OPENCODE_EXE = process.env.M3B22_OPENCODE_PATH ?? path.join(M3_ROOT, 'cli', 'bin', 'opencode.exe')
const DSH_HOME = path.join(M3_ROOT, 'm3b22-dsh-home')
const LOGS = path.join(HERE, 'logs')
const DSH_CMD = process.env.DSH_CMD ?? path.join(process.env.LOCALAPPDATA ?? path.join(os.homedir(), 'AppData', 'Local'), 'Programs', 'DeepSeek Harness', 'resources', 'runtime', 'cli', 'bin', 'dsh.cmd')
const FAKE_SECRET = 'sk-m3b22-local-mock-secret-1234567890'
fs.mkdirSync(LOGS, { recursive: true })

const checks = []
const check = (id, ok, detail) => { checks.push({ id, ok: Boolean(ok), ...(detail === undefined ? {} : { detail }) }); console.log((ok ? 'ok   ' : 'FAIL ') + id + (ok || detail === undefined ? '' : ' — ' + JSON.stringify(detail))) }

function createMockLlm() {
  const requests = []
  const server = http.createServer((req, res) => {
    const chunks = []
    req.on('data', (c) => chunks.push(c))
    req.on('end', async () => {
      let body; try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')) } catch { body = {} }
      const lastUser = [...(body?.messages ?? [])].reverse().find((m) => m?.role === 'user')
      const lastText = typeof lastUser?.content === 'string' ? lastUser.content : (Array.isArray(lastUser?.content) ? lastUser.content.filter((c) => c?.type === 'text').map((c) => c.text ?? '').join(' ') : '')
      const text = JSON.stringify(body?.messages ?? [])
      const isNative = text.includes('M3B22_NATIVE')
      const toolResults = (body?.messages ?? []).flatMap((m) => m?.role === 'user' && Array.isArray(m.content) ? m.content : []).filter((c) => c?.type === 'tool_result').length
      requests.push({ url: req.url, model: body?.model, kind: isNative ? 'native' : 'opencode', credentialMatchesFake: String(req.headers['x-api-key'] ?? '') === FAKE_SECRET, at: Date.now(), hasCancel: text.includes('cancel profile'), hasSlow: text.includes('M3B22_SLOW'), toolResults })
      if (!String(req.url).endsWith('/messages')) { res.writeHead(404); res.end('{}'); return }
      let script
      if (isNative) script = { deltas: ['M3B22_NATIVE_OK'], tools: [] }
      else if (text.includes('M3B22_APPROVAL_ALLOW') && toolResults === 0) script = { deltas: [], tools: [{ id: 'toolu_b22_allow', name: 'shell', input: { command: 'echo approval-allow' } }] }
      else if (text.includes('M3B22_APPROVAL_ALLOW')) script = { deltas: ['M3B22_ALLOW_OK'], tools: [] }
      else if (text.includes('M3B22_APPROVAL_TIMEOUT') && toolResults === 0) script = { deltas: [], tools: [{ id: 'toolu_b22_timeout', name: 'shell', input: { command: 'echo approval-timeout' } }] }
      else if (text.includes('M3B22_APPROVAL_TIMEOUT')) script = { deltas: ['M3B22_TIMEOUT_OK'], tools: [] }
      else script = { deltas: ['M3B22_PROFILE_OK'], tools: [] }
      if (script.delayMs > 0) await new Promise((r) => setTimeout(r, script.delayMs))
      if (res.destroyed) return
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' })
      const ev = (event, data) => res.write('event: ' + event + '\ndata: ' + JSON.stringify(data) + '\n\n')
      ev('message_start', { type: 'message_start', message: { id: 'msg_b21', type: 'message', role: 'assistant', model: body?.model ?? 'deepseek-flash', content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } } })
      let index = 0
      for (const delta of script.deltas) { ev('content_block_start', { type: 'content_block_start', index, content_block: { type: 'text', text: '' } }); ev('content_block_delta', { type: 'content_block_delta', index, delta: { type: 'text_delta', text: delta } }); ev('content_block_stop', { type: 'content_block_stop', index }); index++ }
      for (const tool of script.tools) { ev('content_block_start', { type: 'content_block_start', index, content_block: { type: 'tool_use', id: tool.id, name: tool.name, input: {} } }); ev('content_block_delta', { type: 'content_block_delta', index, delta: { type: 'input_json_delta', partial_json: JSON.stringify(tool.input) } }); ev('content_block_stop', { type: 'content_block_stop', index }); index++ }
      ev('message_delta', { type: 'message_delta', delta: { stop_reason: script.tools.length ? 'tool_use' : 'end_turn', stop_sequence: null }, usage: { output_tokens: 3 } })
      ev('message_stop', { type: 'message_stop' })
      res.end()
    })
  })
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ url: 'http://127.0.0.1:' + server.address().port + '/anthropic', requests, close: () => new Promise((done) => { server.close(() => done()); server.closeAllConnections?.() }) })))
}
function ensureJunction(linkPath, target) {
  fs.mkdirSync(path.dirname(linkPath), { recursive: true })
  try { const st = fs.lstatSync(linkPath); if (st.isSymbolicLink() || st.isDirectory()) { if (fs.realpathSync(linkPath).toLowerCase() === fs.realpathSync(target).toLowerCase()) return; fs.rmSync(linkPath, { recursive: true, force: true }) } } catch {}
  fs.symlinkSync(target, linkPath, 'junction')
}
function prepareProfile(profileName, mockBaseURL) {
  const profileDir = path.join(DSH_HOME, 'profiles', profileName)
  const workDir = path.join(DSH_HOME, 'work', profileName)
  fs.rmSync(profileDir, { recursive: true, force: true })
  fs.rmSync(path.join(DSH_HOME, 'sessions'), { recursive: true, force: true })
  fs.rmSync(workDir, { recursive: true, force: true })
  fs.mkdirSync(profileDir, { recursive: true }); fs.mkdirSync(workDir, { recursive: true })
  fs.writeFileSync(path.join(profileDir, 'package.json'), JSON.stringify({ name: 'dsh-profile-' + profileName, private: true, dependencies: { 'dsh-agent-runtime-dock': 'link:' + REPO_PACKAGE.replace(/\\/g, '/'), 'm3b22-approval-probe': 'link:' + PROBE_PACKAGE.replace(/\\/g, '/') }, dsh: { profile: { bundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-headless', 'dsh-agent-runtime-dock'] } } }, null, 2) + '\n')
  fs.writeFileSync(path.join(profileDir, 'cordis.patch.yml'), [
    '# M3-B2.2.1 isolated temporary profile',
    '- id: agent-runtime-dock', '  config:', '    nativeDriverId: native', '    defaultDriver: native', '    maxParallelToolCalls: 1', '    sessionDrivers: {}', '    openCode:', '      approvalTimeoutMs: 800', '    management:', '      persist: false', '      autoDetectOnStart: false', '      console:', '        enabled: false', '',
    '- id: llm-deepseek', '  config:', `    baseURL: '${mockBaseURL}'`, '',
    '- insert:', '    - id: m3b22-approval-probe', '      name: m3b22-approval-probe',
  ].join('\n') + '\n')
  fs.writeFileSync(path.join(profileDir, 'cordis.yml'), '[]\n')
  fs.writeFileSync(path.join(profileDir, 'pnpm-workspace.yaml'), 'packages:\n  - .\nnodeLinker: hoisted\nautoInstallPeers: false\n')
  ensureJunction(path.join(profileDir, 'node_modules', 'dsh-agent-runtime-dock'), REPO_PACKAGE)
  ensureJunction(path.join(profileDir, 'node_modules', 'm3b22-approval-probe'), PROBE_PACKAGE)
  return { workDir }
}
function runDsh(profileName, args, label, env) {
  const runtimeDir = path.resolve(path.dirname(DSH_CMD), '..', '..')
  const appRoot = path.resolve(runtimeDir, '..', '..')
  const exe = path.join(appRoot, 'DeepSeek Harness.exe')
  const cliJs = path.join(runtimeDir, '..', 'app.asar', 'dsh', 'node_modules', '@deepseek-ai', 'dsh-desktop-host', 'lib', 'cli.js')
  return new Promise((resolve) => {
    const child = spawn(exe, ['--expose-internals', cliJs, ...args], { cwd: path.join(DSH_HOME, 'work', profileName), env: { ...process.env, DSH_HOME, ELECTRON_RUN_AS_NODE: '1', ...env }, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
    let stdout = '', stderr = ''
    child.stdout.on('data', (c) => { stdout += c.toString() })
    child.stderr.on('data', (c) => { stderr += c.toString() })
    child.on('close', (code) => { fs.writeFileSync(path.join(LOGS, label + '.stdout.txt'), stdout); fs.writeFileSync(path.join(LOGS, label + '.stderr.txt'), stderr); resolve({ status: code, stdout, stderr }) })
  })
}

async function main() {
  if (!fs.existsSync(OPENCODE_EXE)) throw new Error('OpenCode binary missing')
  const mock = await createMockLlm()
  const profileName = 'm3b22-approval'
  const { workDir } = prepareProfile(profileName, mock.url)
  const reportPath = path.join(LOGS, 'probe-control.json')
  fs.rmSync(reportPath, { force: true })
  const run = await runDsh(profileName, ['--profile', profileName, '--json', 'M3B22_NATIVE reply with exactly M3B22_NATIVE_OK'], 'control-run', {
    DEEPSEEK_API_KEY: FAKE_SECRET, M3B22_REPORT_PATH: reportPath, M3B22_WORK_DIR: path.join(workDir, 'opencode-work'), M3B22_OPENCODE_PATH: OPENCODE_EXE,
  })
  const report = fs.existsSync(reportPath) ? JSON.parse(fs.readFileSync(reportPath, 'utf8')) : undefined
  const final = String(run.stdout).split(/\r?\n/).filter((l) => l.trim().startsWith('{')).map((l) => { try { return JSON.parse(l) } catch {} }).find((e) => e?.type === 'final')
  check('cli.exit-zero', run.status === 0, { status: run.status, stderr: run.stderr.split(/\r?\n/).slice(-3) })
  check('native-unaffected', final?.text === 'M3B22_NATIVE_OK', final)
  check('probe.report-written', Boolean(report), report?.error)
  check('allow.audit-pair', report?.allow?.askedCount === 1 && report?.allow?.decidedCount === 1 && report?.allow?.decided?.[0]?.outcome === 'allowed-once', report?.allow)
  check('allow.tool-executed', report?.allow?.toolOutcomes?.includes('tool.completed') && report?.allow?.status === 'idle' && report?.allow?.turnEndReasons?.[0]?.kind === 'completed', report?.allow)
  check('timeout.decided-cancelled', report?.timeout?.askedCount === 1 && report?.timeout?.decidedCount === 1 && report?.timeout?.decided?.[0]?.outcome === 'cancelled', report?.timeout)
  check('timeout.no-tool-completed', !report?.timeout?.toolOutcomes?.includes('tool.completed') && report?.timeout?.status === 'idle', report?.timeout)
  check('timeout.bounded', report?.timeout?.elapsedMs > 0 && report?.timeout?.elapsedMs < 6000, report?.timeout?.elapsedMs)
  check('no-pending-approvals', report?.allow?.bridge?.active?.length === 0 && report?.timeout?.bridge?.active?.length === 0)
  check('answerer-called-both', report?.answererCalls?.length === 2, report?.answererCalls)
  check('runtime-disposed', report?.activeSessionsAfterDispose === 0)
  check('mock-credentials-ok', mock.requests.length > 0 && mock.requests.every((r) => r.credentialMatchesFake), mock.requests.map((r) => r.kind))
  const summary = { generatedAt: new Date().toISOString(), checks, ok: checks.every((c) => c.ok), report }
  fs.writeFileSync(path.join(LOGS, 'm3b22-report.json'), JSON.stringify(summary, null, 2) + '\n')
  const lines = ['M3-B2.2.1 real DSH CLI Profile approval integration', '', ...checks.map((c) => (c.ok ? 'ok   ' : 'FAIL ') + c.id + (c.ok || c.detail === undefined ? '' : ' — ' + JSON.stringify(c.detail))), '', 'TOTAL: ' + (summary.ok ? 'PASS' : 'FAIL') + ' — ' + checks.filter((c) => c.ok).length + '/' + checks.length + ' checks']
  fs.writeFileSync(path.join(LOGS, 'm3b22-report.txt'), lines.join('\n') + '\n')
  console.log(lines.at(-1))

  process.exitCode = summary.ok ? 0 : 1
  await mock.close()
}
await main().catch((e) => { console.error(e?.stack ?? String(e)); process.exitCode = 1 })