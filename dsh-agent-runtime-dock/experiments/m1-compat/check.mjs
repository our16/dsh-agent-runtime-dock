/**
 * M1 compatibility canary for Plan C (Factory Capture).
 *
 * Plan C depends on internal host shapes that are not a public plugin API:
 *   - Cordis `ctx.isolate()/extend()/plugin()` and Fiber states;
 *   - AgentRegistry's public registry surface (facade delegates all of it);
 *   - AgentLoop registering its factory through `ctx.agents.setFactory(...)`
 *     inside a Cordis effect and implementing createAgent/resume/createFromData;
 *   - the single-factory slot error semantics;
 *   - `appendPluginRecord` / `pluginRecordOf` for the Dock's link record;
 *   - `LlmAdapter` and `createUserMessage` used by the Native Driver.
 *
 * This script statically checks these invariants against a source tree and
 * emits explicit findings. It is intentionally run on every DSH update before
 * trusting Phase M1's L1 suite; it cannot replace the real L1/Profile tests.
 */

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { DEFAULT_DSH_NODE_MODULES, hasDshPackages, resolveDshNodeModules } from '../../test-support/dsh.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const LOGS_DIR = path.join(HERE, 'logs')

function readConfigText(packageDir) {
  if (!fs.existsSync(packageDir)) return ''
  const parts = []
  for (const sub of ['src', 'lib']) {
    const dir = path.join(packageDir, sub)
    if (!fs.existsSync(dir)) continue
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.isFile() && /\.(ts|js|mjs)$/.test(entry.name)) {
        parts.push(fs.readFileSync(path.join(dir, entry.name), 'utf8'))
      }
    }
  }
  return parts.join('\n')
}

function findPackage(packagesRoot, name) {
  const shortName = name.replace('@deepseek-ai/', '')
  const direct = path.join(packagesRoot, shortName)
  if (fs.existsSync(path.join(direct, 'package.json'))) return direct
  const candidates = [
    name.replace('@deepseek-ai/', ''),
    name.replace('@deepseek-ai/dsh-', ''),
    `${name.replace('@deepseek-ai/dsh-', '')}`,
  ]
  for (const sub of ['core', 'session', 'llm', 'boot', 'bundle', 'interaction', 'fs']) {
    for (const candidate of new Set([name.replace('@deepseek-ai/', ''), `${name.replace('@deepseek-ai/dsh-', '')}`, ...candidates])) {
      const dir = path.join(packagesRoot, sub, candidate)
      if (fs.existsSync(path.join(dir, 'package.json'))) return dir
    }
  }
  return undefined
}

export function checkTree(packagesRoot, label) {
  const findings = []
  const add = (id, ok, detail) => findings.push({ id, ok: Boolean(ok), ...(detail === undefined ? {} : { detail }) })
  const packageDir = (name) => findPackage(packagesRoot, name)
  const read = (name) => {
    const dir = packageDir(name)
    return dir === undefined ? '' : readConfigText(dir)
  }
  const versionOf = (name) => {
    const dir = packageDir(name)
    if (dir === undefined) return undefined
    try {
      return JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8')).version
    } catch {
      return undefined
    }
  }

  const agentLoop = read('@deepseek-ai/dsh-agent-loop')
  const agent = read('@deepseek-ai/dsh-agent')
  const sessionStore = read('@deepseek-ai/dsh-session-store')
  const llm = read('@deepseek-ai/dsh-llm')
  const systemPrompt = read('@deepseek-ai/dsh-system-prompt')

  add('dsh-agent-loop:presents', agentLoop.length > 0, versionOf('@deepseek-ai/dsh-agent-loop'))
  add('dsh-agent-loop:registers-factory-through-effect', /ctx\.effect\(\(\)\s*=>\s*ctx\.agents\.setFactory\(/.test(agentLoop))
  add('dsh-agent-loop:implements-start', /\bstart\s*[:(]\s*\(?\s*ownerCtx/.test(agentLoop))
  add('dsh-agent-loop:injects-sessionData', /sessionData/.test(agentLoop))
  add('dsh-agent:factory-start', /\bstart\s*[:(]\s*\(?\s*ownerCtx/.test(agent))
  add('dsh-agent:registry-setFactory', /setFactory\s*\(/.test(agent))
  add('dsh-agent:registry-rejects-second-factory', /already registered/.test(agent))
  for (const method of [
    'turnBoundaryOf',
    'currentInitiator',
    'requireInitiator',
    'withInitiator',
    'withoutInitiator',
    'createFromData',
    'enter',
    'announce',
    'get(',
    'list(',
  ]) {
    add(`dsh-agent:method-${method.replace('(', '')}`, agent.includes(method), method)
  }
  add('dsh-session-store:appendPluginRecord', /function\s+appendPluginRecord/.test(sessionStore) || /appendPluginRecord/.test(sessionStore))
  add('dsh-session-store:pluginRecordOf', /pluginRecordOf/.test(sessionStore))
  add('dsh-llm:LlmAdapter', /class\s+LlmAdapter/.test(llm))
  add('dsh-llm:createUserMessage', /createUserMessage/.test(llm))
  add('dsh-system-prompt:variable', /variable\s*\(/.test(systemPrompt))

  return {
    label,
    packagesRoot,
    versions: {
      agentLoop: versionOf('@deepseek-ai/dsh-agent-loop'),
      agent: versionOf('@deepseek-ai/dsh-agent'),
      sessionStore: versionOf('@deepseek-ai/dsh-session-store'),
      llm: versionOf('@deepseek-ai/dsh-llm'),
    },
    findings,
    supported: findings.every((finding) => finding.ok),
  }
}

function main() {
  const currentRoot = path.join(resolveDshNodeModules(), '@deepseek-ai')
  const reports = []
  if (hasDshPackages()) {
    reports.push(checkTree(currentRoot, 'target-0.4.0-rc.1 (Desktop asar)'))
  } else {
    reports.push({ label: 'target-0.4.0-rc.1 (Desktop asar)', packagesRoot: currentRoot, supported: false, error: 'not found; set DSH_NODE_MODULES' })
  }
  const sourceRoot = process.env.DSH_SOURCE_PACKAGES
  if (typeof sourceRoot === 'string' && sourceRoot.length > 0 && fs.existsSync(sourceRoot)) {
    reports.push(checkTree(sourceRoot, `source tree (${sourceRoot})`))
  }
  const legacyRoot = process.env.DSH_LEGACY_SOURCE_PACKAGES ?? 'F:/github/deepseek-harness/packages'
  if (fs.existsSync(legacyRoot)) {
    reports.push(checkTree(legacyRoot, 'historical source tree'))
  }

  const target = reports[0]
  const summary = {
    experiment: 'm1-compat-canary',
    generatedAt: new Date().toISOString(),
    reports,
    ok: Boolean(target?.supported),
  }
  fs.mkdirSync(LOGS_DIR, { recursive: true })
  fs.writeFileSync(path.join(LOGS_DIR, 'm1-compat-report.json'), JSON.stringify(summary, null, 2) + '\n')
  const lines = ['M1 Factory Capture compatibility canary', `generated: ${summary.generatedAt}`, '']
  for (const report of reports) {
    lines.push(`[${report.supported ? 'SUPPORTED' : 'UNSUPPORTED'}] ${report.label}`)
    if (report.error) lines.push(`  ERROR ${report.error}`)
    for (const finding of report.findings ?? []) {
      lines.push(`  ${finding.ok ? 'ok  ' : 'FAIL'} ${finding.id}`)
    }
    lines.push('')
  }
  lines.push(`RESULT target supported: ${summary.ok}`)
  fs.writeFileSync(path.join(LOGS_DIR, 'm1-compat-report.txt'), lines.join('\n') + '\n')
  console.log(lines.join('\n'))
  process.exitCode = summary.ok ? 0 : 1
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main()
}
