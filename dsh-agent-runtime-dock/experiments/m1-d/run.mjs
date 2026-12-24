/**
 * M1-D — real DSH CLI / independent profile verification.
 *
 * Uses ONLY a temporary DSH_HOME (never ~/.dsh) with a dedicated profile
 * `m1-dock-test` (bundles: dsh-base + dsh-headless + dsh-agent-runtime-dock).
 * The Dock package and the mock LLM provider are linked into the profile's
 * node_modules as junctions, so no dependency is copied into this repository
 * and the production `desktop` profile is never touched.
 *
 * Verifies:
 *   - composed profile disables the official `agent-loop` row and inserts the Dock;
 *   - real headless CLI boots through the Dock and prints the mock reply;
 *   - a second CLI process resumes the same Session through the persisted link;
 *   - the stored session log carries created + resumed link records, all plugin
 *     records are ignorable, and no unexpected event types appear.
 */

import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import zlib from 'node:zlib'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const REPO_PACKAGE = path.resolve(HERE, '..', '..')
const MOCK_PACKAGE = path.join(HERE, 'fixtures', 'm1-mock-llm')
const DSH_HOME = process.env.M1_DSH_HOME ?? path.join(os.tmpdir(), 'opencode', 'm1-dsh-home')
const PROFILE_NAME = 'm1-dock-test'
const PROFILE_DIR = path.join(DSH_HOME, 'profiles', PROFILE_NAME)
const WORK_DIR = path.join(DSH_HOME, 'work')
const SESSIONS_DIR = path.join(DSH_HOME, 'sessions')
const LOGS_DIR = path.join(HERE, 'logs')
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
      const current = fs.realpathSync(linkPath)
      const wanted = fs.realpathSync(target)
      if (current.toLowerCase() === wanted.toLowerCase()) return
      fs.rmSync(linkPath, { recursive: true, force: true })
    }
  } catch {
    // absent
  }
  fs.symlinkSync(target, linkPath, 'junction')
}

function prepareProfile() {
  fs.mkdirSync(PROFILE_DIR, { recursive: true })
  fs.mkdirSync(WORK_DIR, { recursive: true })
  fs.mkdirSync(path.join(DSH_HOME, 'profiles'), { recursive: true })
  const manifest = {
    name: `dsh-profile-${PROFILE_NAME}`,
    private: true,
    dependencies: {
      'dsh-agent-runtime-dock': `link:${REPO_PACKAGE.replace(/\\/g, '/')}`,
      'm1-mock-llm': `link:${MOCK_PACKAGE.replace(/\\/g, '/')}`,
    },
    dsh: {
      profile: {
        bundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-headless', 'dsh-agent-runtime-dock'],
      },
    },
  }
  fs.writeFileSync(path.join(PROFILE_DIR, 'package.json'), JSON.stringify(manifest, null, 2) + '\n')
  fs.writeFileSync(
    path.join(PROFILE_DIR, 'cordis.patch.yml'),
    [
      '# M1-D independent test profile user layer (temporary DSH_HOME only).',
      '- id: agent-default-model',
      '  config:',
      '    provider: m1-ping',
      '    model: ping',
      '',
      '- insert:',
      '    - id: m1-mock-llm',
      '      name: m1-mock-llm',
      '      config:',
      '        reply: pong from m1 mock',
      '',
    ].join('\n'),
  )
  if (!fs.existsSync(path.join(PROFILE_DIR, 'cordis.yml'))) fs.writeFileSync(path.join(PROFILE_DIR, 'cordis.yml'), '[]\n')
  if (!fs.existsSync(path.join(PROFILE_DIR, 'pnpm-workspace.yaml'))) {
    fs.writeFileSync(path.join(PROFILE_DIR, 'pnpm-workspace.yaml'), 'packages:\n  - .\nnodeLinker: hoisted\nautoInstallPeers: false\n')
  }
  ensureJunction(path.join(PROFILE_DIR, 'node_modules', 'dsh-agent-runtime-dock'), REPO_PACKAGE)
  ensureJunction(path.join(PROFILE_DIR, 'node_modules', 'm1-mock-llm'), MOCK_PACKAGE)
  // Fresh sessions/work for a deterministic run.
  fs.rmSync(SESSIONS_DIR, { recursive: true, force: true })
  for (const entry of fs.readdirSync(WORK_DIR)) fs.rmSync(path.join(WORK_DIR, entry), { recursive: true, force: true })
}

function resolveLauncher() {
  // Mirror dsh.cmd: run the Desktop executable as Node against the CLI entry.
  const runtimeDir = path.resolve(path.dirname(DSH_CMD), '..', '..')
  const appRoot = path.resolve(runtimeDir, '..', '..')
  const exe = path.join(appRoot, 'DeepSeek Harness.exe')
  const cliJs = path.join(runtimeDir, '..', 'app.asar', 'dsh', 'node_modules', '@deepseek-ai', 'dsh-desktop-host', 'lib', 'cli.js')
  return { exe, cliJs }
}

function runDsh(args, label) {
  const { exe, cliJs } = resolveLauncher()
  const result = spawnSync(exe, ['--expose-internals', cliJs, ...args], {
    cwd: WORK_DIR,
    env: { ...process.env, DSH_HOME, ELECTRON_RUN_AS_NODE: '1' },
    encoding: 'utf8',
    timeout: 180000,
    windowsHide: true,
  })
  const stdout = result.stdout ?? ''
  const stderr = result.stderr ?? ''
  fs.writeFileSync(path.join(LOGS_DIR, `${label}.stdout.txt`), stdout)
  fs.writeFileSync(path.join(LOGS_DIR, `${label}.stderr.txt`), stderr)
  return { status: result.status, stdout, stderr, error: result.error }
}

function parseJsonLines(text) {
  const events = []
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim()
    if (!trimmed.startsWith('{')) continue
    try {
      events.push(JSON.parse(trimmed))
    } catch {
      // ignore non-JSON diagnostic lines
    }
  }
  return events
}

function findSessionFile(sessionId) {
  const stack = [SESSIONS_DIR]
  while (stack.length > 0) {
    const dir = stack.pop()
    if (!fs.existsSync(dir)) continue
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) {
        if (entry.name === sessionId) return findLogInDir(full)
        stack.push(full)
      }
    }
  }
  return undefined
}

function findLogInDir(dir) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    if (entry.isFile() && /^session\.v\d+\.jsonl(\.zstd)?$/.test(entry.name)) return full
  }
  return undefined
}

function readSessionEvents(file) {
  const buffer = fs.readFileSync(file)
  const text = file.endsWith('.zstd') ? zlib.zstdDecompressSync(buffer).toString('utf8') : buffer.toString('utf8')
  return text.split(/\r?\n/).filter(Boolean).map((line) => JSON.parse(line))
}

const report = {
  experiment: 'm1-d-real-profile',
  generatedAt: new Date().toISOString(),
  dshHome: DSH_HOME,
  profile: PROFILE_NAME,
  dshCmd: DSH_CMD,
  steps: [],
  checks: [],
}

async function main() {
  fs.mkdirSync(LOGS_DIR, { recursive: true })
  prepareProfile()

  // 1) composed config
  const dump = runDsh(['--profile', PROFILE_NAME, '--dump-config'], 'dump-config')
  report.steps.push({ step: 'dump-config', exitCode: dump.status, stderr: dump.stderr.trim().split(/\r?\n/).slice(-3) })
  const configOk = dump.status === 0 && dump.stdout.includes('id: agent-runtime-dock') && dump.stdout.includes('name: dsh-agent-runtime-dock')
  check('dump-config.exit-zero', dump.status === 0, dump.status)
  check('dump-config.dock-row-present', configOk)
  check(
    'dump-config.official-agent-loop-disabled',
    /- id: agent-loop\r?\n\s+name: '@deepseek-ai\/dsh-agent-loop'\r?\n\s+disabled: true/.test(dump.stdout),
  )
  check('dump-config.mock-llm-row-present', /- id: m1-mock-llm\r?\n\s+name: m1-mock-llm/.test(dump.stdout))
  check('dump-config.default-model-patched', /- id: agent-default-model\r?\n\s+name: '@deepseek-ai\/dsh-agent-default-model'\r?\n\s+config:\r?\n\s+provider: m1-ping\r?\n\s+model: ping/.test(dump.stdout))

  // 2) fresh headless run through the Dock
  const run1 = runDsh(['--profile', PROFILE_NAME, '--json', 'say ping'], 'run-1-create')
  const events1 = parseJsonLines(run1.stdout)
  const sessionEvent = events1.find((e) => e.type === 'session')
  const final1 = events1.find((e) => e.type === 'final')
  const sessionId = sessionEvent?.sessionId
  report.run1 = { exitCode: run1.status, sessionId, events: events1 }
  check('run1.exit-zero', run1.status === 0, run1.status)
  check('run1.session-id-emitted', typeof sessionId === 'string' && sessionId.startsWith('session-'), sessionId)
  check('run1.dock-native-reply', final1?.text === 'pong from m1 mock', final1)
  check('run1.turn-1-completed', final1?.reason?.kind === 'completed' && events1.some((e) => e.type === 'status' && e.phase === 'turn_end' && e.turn === 1 && e.reason?.kind === 'completed'))
  check('run1.turn-start-step-start-present', events1.some((e) => e.type === 'status' && e.phase === 'turn_start') && events1.some((e) => e.type === 'status' && e.phase === 'step_start'))
  check('run1.no-dock-error-in-stderr', !/agent-runtime-dock.*(error|failed)|FactoryCaptureError/i.test(run1.stderr), run1.stderr.split(/\r?\n/).slice(-3))

  // 3) second process resumes the same Session through the persisted link
  check('run2.prerequisite-session', typeof sessionId === 'string')
  const run2 = sessionId
    ? runDsh(['--profile', PROFILE_NAME, '--session-id', sessionId, '--json', 'second turn'], 'run-2-resume')
    : { status: -1, stdout: '', stderr: 'no session id' }
  const events2 = parseJsonLines(run2.stdout)
  const final2 = events2.find((e) => e.type === 'final')
  report.run2 = { exitCode: run2.status, events: events2 }
  check('run2.exit-zero', run2.status === 0, run2.status)
  check('run2.same-session-id', events2.find((e) => e.type === 'session')?.sessionId === sessionId)
  check('run2.resumed-turn-2-completed', events2.some((e) => e.type === 'status' && e.phase === 'turn_start' && e.turn === 2) && final2?.reason?.kind === 'completed' && final2?.text === 'pong from m1 mock')
  check('run2.no-dock-error-in-stderr', !/agent-runtime-dock.*(error|failed)|FactoryCaptureError/i.test(run2.stderr), run2.stderr.split(/\r?\n/).slice(-3))

  // 4) inspect the durable Session log
  const file = sessionId ? findSessionFile(sessionId) : undefined
  check('session.file-found', Boolean(file), file)
  let events = []
  if (file) {
    events = readSessionEvents(file)
    report.sessionFile = file
    report.linkRecords = events.filter((e) => e.type === 'plugin:agent-driver/session-link').map((e) => e.data)
  }
  const links = report.linkRecords ?? []
  check('session.link-created-record', links.length >= 1 && links[0].driverId === 'native' && links[0].bindingMode === 'created' && links[0].nativeSessionId === sessionId, links[0])
  check('session.link-resumed-record', links.length >= 2 && links.at(-1).driverId === 'native' && links.at(-1).bindingMode === 'resumed' && links.at(-1).nativeSessionId === sessionId, links.at(-1))
  check('session.link-createdAt-preserved', links.length >= 2 && links.every((link) => link.createdAt === links[0].createdAt), links.map((link) => link.createdAt))
  check('session.link-config-fingerprint-stable', links.length >= 2 && links.every((link) => link.configFingerprint === links[0].configFingerprint), links.map((link) => link.configFingerprint))
  const pluginRecords = events.filter((event) => typeof event.type === 'string' && event.type.startsWith('plugin:'))
  check('session.plugin-records-only-link', pluginRecords.length >= 2 && pluginRecords.every((event) => event.type === 'plugin:agent-driver/session-link'))
  check('session.plugin-records-all-ignorable', pluginRecords.every((event) => event.ignorable === true), pluginRecords.map((e) => ({ type: e.type, ignorable: e.ignorable })))
  const eventTypes = [...new Set(events.map((event) => event.type))]
  report.eventTypes = eventTypes
  check('session.native-turn-events-present', ['turn/start', 'step/start', 'user/message', 'assistant/message', 'step/end', 'turn/end'].every((type) => eventTypes.includes(type)), eventTypes)
  const assistantEvents = events.filter((event) => event.type === 'assistant/message')
  const assistantTexts = assistantEvents.map((event) => event.data?.message?.content?.find((b) => b.type === 'text')?.text)
  report.assistantTexts = assistantTexts
  check('session.two-assistant-replies', assistantTexts.length === 2 && assistantTexts.every((text) => text === 'pong from m1 mock'), assistantTexts)
  const turnEnds = events.filter((event) => event.type === 'turn/end')
  report.turnEnds = turnEnds.map((event) => event.data)
  check('session.two-completed-turns', turnEnds.length === 2 && turnEnds.every((event) => event.data?.reason?.kind === 'completed'), turnEnds.map((e) => e.data))

  report.checks = checks
  report.ok = checks.length > 0 && checks.every((c) => c.ok)
  fs.writeFileSync(path.join(LOGS_DIR, 'm1-d-report.json'), JSON.stringify(report, null, 2) + '\n')
  const lines = [
    'M1-D real DSH CLI / independent profile verification',
    `generated: ${report.generatedAt}`,
    `DSH_HOME: ${DSH_HOME}`,
    `profile: ${PROFILE_NAME}`,
    `session: ${sessionId ?? '(none)'}`,
    '',
    ...checks.map((c) => `${c.ok ? 'ok  ' : 'FAIL'} ${c.id}${c.ok || c.detail === undefined ? '' : ` — ${JSON.stringify(c.detail)}`}`),
    '',
    `TOTAL: ${report.ok ? 'PASS' : 'FAIL'} — ${checks.filter((c) => c.ok).length}/${checks.length} checks`,
  ]
  fs.writeFileSync(path.join(LOGS_DIR, 'm1-d-report.txt'), lines.join('\n') + '\n')
  console.log(lines.at(-1))
  process.exitCode = report.ok ? 0 : 1
}

await main().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
