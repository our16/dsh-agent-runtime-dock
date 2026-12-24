/** M3-B2.3 — real DSH CLI Profile integration for Host Tool Bridge (discovery + execution + dynamic reconnect). */
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const REPO_PACKAGE = path.resolve(HERE, '..', '..')
const PROBE_PACKAGE = path.join(HERE, 'fixtures', 'm3b233-host-tool-probe')
const M3_ROOT = process.env.M3B23_ROOT ?? path.join(os.tmpdir(), 'opencode', 'm3-opencode')
const OPENCODE_EXE = process.env.M3B23_OPENCODE_PATH ?? path.join(M3_ROOT, 'cli', 'bin', 'opencode.exe')
const DSH_HOME = process.env.M3B23_DSH_HOME ?? path.join(M3_ROOT, 'm3b233-dsh-home')
const LOGS = path.join(HERE, 'logs')
const DSH_CMD = process.env.DSH_CMD ?? path.join(process.env.LOCALAPPDATA ?? path.join(os.homedir(), 'AppData', 'Local'), 'Programs', 'DeepSeek Harness', 'resources', 'runtime', 'cli', 'bin', 'dsh.cmd')
const FAKE_SECRET = 'sk-m3b233-local-mock-secret-1234567890'
fs.mkdirSync(LOGS, { recursive: true })

const checks = []
const check = (id, ok, detail) => { checks.push({ id, ok: Boolean(ok), ...(detail === undefined ? {} : { detail }) }); console.log((ok ? 'ok   ' : 'FAIL ') + id + (ok || detail === undefined ? '' : ' — ' + JSON.stringify(detail))) }

function lastPromptText(body) {
  const messages = Array.isArray(body?.messages) ? body.messages : []
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]
    if (m?.role !== 'user') continue
    if (typeof m.content === 'string' && m.content.trim().length > 0) return m.content
    if (Array.isArray(m.content)) {
      const text = m.content.filter((c) => c?.type === 'text').map((c) => c.text ?? '').join(' ').trim()
      if (text.length > 0) return text
    }
  }
  return ''
}
function lastMessageIsToolResult(body) {
  const messages = Array.isArray(body?.messages) ? body.messages : []
  const last = messages.at(-1)
  return last?.role === 'user' && Array.isArray(last.content) && last.content.some((c) => c?.type === 'tool_result')
}
function createMockLlm() {
  const requests = []
  const server = http.createServer((req, res) => {
    const chunks = []
    req.on('data', (c) => chunks.push(c))
    req.on('end', async () => {
      let body; try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')) } catch { body = {} }
      const prompt = lastPromptText(body)
      const withResult = lastMessageIsToolResult(body)
      const text = JSON.stringify(body?.messages ?? [])
      requests.push({ url: req.url, model: body?.model, promptSnippet: prompt.slice(0, 160), toolNames: (body?.tools ?? []).map((t) => t?.name), credentialMatchesFake: String(req.headers['x-api-key'] ?? '') === FAKE_SECRET || String(req.headers.authorization ?? '') === 'Bearer ' + FAKE_SECRET, at: Date.now(), withResult })
      if (!String(req.url).endsWith('/messages')) { res.writeHead(404); res.end('{}'); return }
      let script
      if (prompt.includes('M3B233_HOST')) {
        script = withResult ? { deltas: ['M3B233_HOST_DONE'], tools: [] } : { deltas: [], tools: [{ id: 'toolu_cli_echo', name: 'dsh_cli_echo', input: { text: 'profile' } }] }
      } else if (prompt.includes('M3B233_DYNAMIC')) {
        script = withResult ? { deltas: ['M3B233_DYNAMIC_DONE'], tools: [] } : { deltas: [], tools: [{ id: 'toolu_cli_dynamic', name: 'dsh_cli_dynamic', input: { text: 'dynamic' } }] }
      } else {
        script = { deltas: ['M3B233_NATIVE_OK'], tools: [] }
      }
      if (script.delayMs > 0) await new Promise((r) => setTimeout(r, script.delayMs))
      if (res.destroyed) return
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' })
      const ev = (event, data) => res.write('event: ' + event + '\ndata: ' + JSON.stringify(data) + '\n\n')
      ev('message_start', { type: 'message_start', message: { id: 'msg_b233', type: 'message', role: 'assistant', model: body?.model ?? 'deepseek-flash', content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } } })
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
  fs.writeFileSync(path.join(profileDir, 'package.json'), JSON.stringify({ name: 'dsh-profile-' + profileName, private: true, dependencies: { 'dsh-agent-runtime-dock': 'link:' + REPO_PACKAGE.replace(/\\/g, '/'), 'm3b233-host-tool-probe': 'link:' + PROBE_PACKAGE.replace(/\\/g, '/') }, dsh: { profile: { bundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-headless', 'dsh-agent-runtime-dock'] } } }, null, 2) + '\n')
  fs.writeFileSync(path.join(profileDir, 'cordis.patch.yml'), [
    '# M3-B2.3 isolated temporary profile',
    '- id: agent-runtime-dock', '  config:', '    nativeDriverId: native', '    defaultDriver: native', '    maxParallelToolCalls: 1', '    sessionDrivers: {}', '    management:', '      persist: false', '      autoDetectOnStart: false', '      console:', '        enabled: false', '',
    '- id: llm-deepseek', '  config:', `    baseURL: '${mockBaseURL}'`, '',
    '- insert:', '    - id: m3b233-host-tool-probe', '      name: m3b233-host-tool-probe',
  ].join('\n') + '\n')
  fs.writeFileSync(path.join(profileDir, 'cordis.yml'), '[]\n')
  fs.writeFileSync(path.join(profileDir, 'pnpm-workspace.yaml'), 'packages:\n  - .\nnodeLinker: hoisted\nautoInstallPeers: false\n')
  ensureJunction(path.join(profileDir, 'node_modules', 'dsh-agent-runtime-dock'), REPO_PACKAGE)
  ensureJunction(path.join(profileDir, 'node_modules', 'm3b233-host-tool-probe'), PROBE_PACKAGE)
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
  const profileName = 'm3b233-host'
  const { workDir } = prepareProfile(profileName, mock.url)
  const reportPath = path.join(LOGS, 'host-tool-probe.json')
  fs.rmSync(reportPath, { force: true })
  const run = await runDsh(profileName, ['--profile', profileName, '--json', 'M3B233_NATIVE reply with exactly M3B233_NATIVE_OK'], 'cli-run', {
    DEEPSEEK_API_KEY: FAKE_SECRET, M3B233_REPORT_PATH: reportPath, M3B233_WORK_DIR: path.join(workDir, 'opencode-work'), M3B233_OPENCODE_PATH: OPENCODE_EXE,
  })
  const report = fs.existsSync(reportPath) ? JSON.parse(fs.readFileSync(reportPath, 'utf8')) : undefined
  const final = String(run.stdout).split(/\r?\n/).filter((l) => l.trim().startsWith('{')).map((l) => { try { return JSON.parse(l) } catch {} }).find((e) => e?.type === 'final')
  check('cli.exit-zero', run.status === 0, { status: run.status, stderr: run.stderr.split(/\r?\n/).slice(-4) })
  check('native-unaffected', final?.text === 'M3B233_NATIVE_OK', final)
  check('probe.report-written', Boolean(report), report?.error)
  check('probe.ok', report?.ok === true, report?.error)
  const first = report?.first
  const second = report?.second
  check('host.first.executed-once', first?.echoCalls?.length === 1, first?.echoCalls)
  check('host.first.call-ids', /^hostcall_/.test(first?.echoCalls?.[0]?.callId ?? '') && first?.echoCalls?.[0]?.hasSignal === true && first?.echoCalls?.[0]?.agentSame === true, first?.echoCalls?.[0])
  check('host.first.result-visible', JSON.stringify(first?.sseSuccess ?? []).includes('CLI_ECHO:profile') && (first?.sseFailed?.length ?? 1) === 0, first?.sseSuccess)
  check('host.first.canonical-name', JSON.stringify(first?.startedNames) === JSON.stringify(['dsh_cli_echo']) && JSON.stringify(first?.completedNames) === JSON.stringify(['dsh_cli_echo']), { started: first?.startedNames, completed: first?.completedNames })
  check('host.first.turn-completed', first?.status === 'idle' && JSON.stringify(first?.turnEndReasons) === JSON.stringify([{ kind: 'completed' }]), first?.turnEndReasons)
  const rec = first?.interactions?.[0]
  check('host.identity-separation', rec?.ocCallId === null && rec?.ocCallIdBinding === 'unavailable' && rec?.dshCallId === first?.echoCalls?.[0]?.callId && rec?.dshToolName === 'cli_echo' && typeof rec?.mcpRequestId === 'number' && rec?.exposedName === 'dsh_cli_echo' && rec?.status === 'completed', rec)
  check('host.no-log', first?.nativeToolCallEvents === 0 && first?.nativeToolResultEvents === 0 && first?.hostCompletedRecords === 1, { calls: first?.nativeToolCallEvents, results: first?.nativeToolResultEvents, records: first?.hostCompletedRecords })
  check('dynamic.refreshed', report?.refreshReady === true && report?.afterDynamic?.tools?.includes('cli_dynamic') === true && report?.afterDynamic?.tools?.includes('cli_echo') === true && report?.afterDynamic?.generation > first?.generation, report?.afterDynamic)
  check('dynamic.executed-once', second?.dynamicCalls?.length === 1, second?.dynamicCalls)
  check('dynamic.result-visible', JSON.stringify(second?.sseSuccess ?? []).includes('CLI_DYNAMIC:dynamic') && (second?.sseFailed?.length ?? 1) === 0, second?.sseSuccess)
  check('dynamic.canonical-name', JSON.stringify(second?.startedNames) === JSON.stringify(['dsh_cli_echo', 'dsh_cli_dynamic']) && JSON.stringify(second?.completedNames) === JSON.stringify(['dsh_cli_echo', 'dsh_cli_dynamic']), { started: second?.startedNames, completed: second?.completedNames })
  check('dynamic.turn-completed', second?.status === 'idle' && second?.turnEndReasons?.length === 2 && second.turnEndReasons.every((reason) => reason?.kind === 'completed'), second?.turnEndReasons)
  check('bridge.disposed', report?.bridgeAfterDispose?.state === 'disposed' && report?.bridgeAfterDispose?.mcp?.running === false && report?.activeSessionsAfterDispose === 0, { state: report?.bridgeAfterDispose?.state, active: report?.activeSessionsAfterDispose })
  check('mock.credentials-ok', mock.requests.length > 0 && mock.requests.every((r) => r.credentialMatchesFake), mock.requests.map((r) => r.credentialMatchesFake))
  check('mock.host-tool-visible', mock.requests.some((r) => r.toolNames.includes('dsh_cli_echo')) && mock.requests.some((r) => r.toolNames.includes('dsh_cli_dynamic')) && mock.requests.every((r) => !r.toolNames.includes('dsh_dsh_cli_echo')), mock.requests.map((r) => ({ p: r.promptSnippet, tools: r.toolNames?.filter((n) => n.startsWith('dsh')) })))
  const summary = { generatedAt: new Date().toISOString(), checks, ok: checks.every((c) => c.ok), report, mockRequests: mock.requests }
  fs.writeFileSync(path.join(LOGS, 'm3b23-report.json'), JSON.stringify(summary, null, 2) + '\n')
  const linesOut = ['M3-B2.3 real DSH CLI Profile Host Tool Bridge integration', '', ...checks.map((c) => (c.ok ? 'ok   ' : 'FAIL ') + c.id + (c.ok || c.detail === undefined ? '' : ' — ' + JSON.stringify(c.detail))), '', 'TOTAL: ' + (summary.ok ? 'PASS' : 'FAIL') + ' — ' + checks.filter((c) => c.ok).length + '/' + checks.length + ' checks']
  fs.writeFileSync(path.join(LOGS, 'm3b23-report.txt'), linesOut.join('\n') + '\n')
  console.log(linesOut.at(-1))
  process.exitCode = summary.ok ? 0 : 1
  await mock.close()
}
await main().catch((e) => { console.error(e?.stack ?? String(e)); process.exitCode = 1 })
