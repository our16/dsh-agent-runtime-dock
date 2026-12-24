/**
 * M3-A test-only Profile probe.
 *
 * Runs inside a real DSH headless Profile boot. It uses the production M2
 * RuntimeModelResolver / OpenCode Model Adapter / Runtime Launcher to launch
 * the real OpenCode v2 CLI with the DSH-resolved model configuration, and
 * writes a sanitized report (never containing credential values or raw env).
 */

import fs from 'node:fs'
import path from 'node:path'

export const name = 'm3a-opencode-probe'
export const inject = ['agentRuntimeManagement']

function redact(text, secret) {
  let value = String(text ?? '')
  if (typeof secret === 'string' && secret.length >= 4) value = value.split(secret).join('[REDACTED]')
  value = value.replace(/\b(sk-[A-Za-z0-9_-]{8,}|Bearer\s+[A-Za-z0-9._~+/=-]{12,})\b/g, '[REDACTED]')
  return value
}

function parseEvents(stdout) {
  const events = []
  for (const line of String(stdout ?? '').split(/\r?\n/)) {
    const trimmed = line.trim()
    if (!trimmed.startsWith('{')) continue
    try { events.push(JSON.parse(trimmed)) } catch { /* ignore non-JSON */ }
  }
  return events
}

export async function apply(ctx) {
  const reportPath = process.env.M3A_REPORT_PATH
  if (!reportPath) return
  const mode = process.env.M3A_MODE ?? 'unknown'
  const workDir = process.env.M3A_WORK_DIR
  const prompt = process.env.M3A_PROMPT ?? 'Reply with exactly: M3A_OK'
  const opencodePath = process.env.M3A_OPENCODE_PATH
  const report = {
    mode,
    generatedAt: new Date().toISOString(),
    ok: false,
    prompt,
  }
  try {
    const manager = ctx.get('agentRuntimeManagement')
    fs.mkdirSync(workDir, { recursive: true })
    report.modelStatus = await manager.getModelStatus()
    manager.updateRuntimeConfig('opencode', { customPath: opencodePath, timeoutMs: 120000 })
    report.runtime = await manager.detectRuntime('opencode')

    // Initial prepare generates the OpenCode config and reveals its exact
    // provider/model reference; then reconstruct args with explicit --model so
    // OpenCode cannot fall back to any other model.
    const spec = await manager.prepareLaunch('opencode', {
      extraArgs: ['run', '--standalone', '--format', 'json', '--auto', prompt],
      cwd: workDir,
      timeoutMs: 120000,
    })
    const modelRef = spec.generatedConfig?.model
    spec.args = ['run', '--standalone', '--format', 'json', '--model', String(modelRef ?? ''), '--auto', prompt]
    const secret = spec.env.DSH_RUNTIME_MODEL_KEY
    const configPath = spec.env.OPENCODE_CONFIG
    const configContent = configPath && fs.existsSync(configPath) ? fs.readFileSync(configPath, 'utf8') : ''
    const generatedText = JSON.stringify(spec.generatedConfig ?? {})
    report.launch = {
      modelRef,
      args: spec.args,
      envKeys: Object.keys(spec.env).sort(),
      hasSecretEnv: typeof secret === 'string' && secret.length > 0,
      secretEnvLength: typeof secret === 'string' ? secret.length : 0,
      parentSecretNameLeakedIntoEnv: Object.hasOwn(spec.env, 'DEEPSEEK_API_KEY'),
      configFileContainsSecret: typeof secret === 'string' && secret.length > 0 && configContent.includes(secret),
      generatedConfigContainsSecret: typeof secret === 'string' && secret.length > 0 && generatedText.includes(secret),
      configPath,
      tempDir: spec.tempDir,
      opencodeConfig: spec.generatedConfig,
      configFileCreated: Boolean(configPath && fs.existsSync(configPath)),
      isolatedDirs: {
        configDirExists: Boolean(spec.env.OPENCODE_CONFIG_DIR && fs.existsSync(spec.env.OPENCODE_CONFIG_DIR)),
        dataDirExists: Boolean(spec.env.XDG_DATA_HOME && fs.existsSync(spec.env.XDG_DATA_HOME)),
        dbPath: spec.env.OPENCODE_DB,
        dbParentIsTemp: Boolean(spec.env.OPENCODE_DB && spec.tempDir && path.resolve(spec.env.OPENCODE_DB).startsWith(path.resolve(spec.tempDir) + path.sep)),
      },
    }

    const handle = manager.launcher.launch(spec, { timeoutMs: 120000, stdin: 'ignore' })
    const result = await handle.exited
    const events = parseEvents(result.stdout)
    const texts = events.filter((event) => event.type === 'text').map((event) => event.part?.text ?? '').join('')
    const sessionIds = [...new Set(events.map((event) => event.sessionID).filter(Boolean))]
    report.result = {
      ok: result.ok,
      exitCode: result.code,
      signal: result.signal,
      timedOut: result.timedOut,
      durationMs: result.durationMs,
      eventCount: events.length,
      eventTypes: [...new Set(events.map((event) => event.type))],
      sessionIds,
      text: texts,
      stepFinishReasons: events.filter((event) => event.type === 'step_finish').map((event) => event.part?.reason),
      stdout: redact(result.stdout, secret).slice(0, 12000),
      stderr: redact(result.stderr, secret).slice(0, 4000),
      stdoutContainsSecret: typeof secret === 'string' && secret.length > 0 && String(result.stdout ?? '').includes(secret),
      stderrContainsSecret: typeof secret === 'string' && secret.length > 0 && String(result.stderr ?? '').includes(secret),
      stdoutContainsModelRef: modelRef ? String(result.stdout ?? '').includes(String(modelRef).split('/')[1]) : false,
    }
    report.cleanup = {
      tempDirExistsAfterExit: fs.existsSync(spec.tempDir),
      tempDirStillInTempRoot: path.resolve(spec.tempDir).startsWith(path.resolve(path.dirname(spec.tempDir))),
    }
    report.ok = true
  } catch (error) {
    report.error = { code: error?.code, message: error?.message ?? String(error) }
  }
  fs.mkdirSync(path.dirname(reportPath), { recursive: true })
  fs.writeFileSync(reportPath, JSON.stringify(report, null, 2) + '\n')
  // Cordis treats a plugin apply return value as an effect; return nothing.
}
