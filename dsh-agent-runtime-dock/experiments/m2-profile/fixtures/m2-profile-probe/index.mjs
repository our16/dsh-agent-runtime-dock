/**
 * M2 profile test fixture: exercises the Manager API + Console API inside a
 * real DSH headless Profile boot and writes a sanitized report file.
 */

import fs from 'node:fs'

export const name = 'm2-profile-probe'
export const inject = ['agentRuntimeManagement', 'agentRuntimeConsole']

export async function apply(ctx) {
  const reportPath = process.env.M2_REPORT_PATH
  if (!reportPath) return
  const token = process.env.M2_PROBE_TOKEN ?? ''
  const manager = ctx.get('agentRuntimeManagement')
  const consoleInfo = ctx.get('agentRuntimeConsole')
  const report = {
    generatedAt: new Date().toISOString(),
    ok: false,
    console: consoleInfo ? { url: consoleInfo.url, port: consoleInfo.port, host: consoleInfo.host } : undefined,
  }
  try {
    const snapshot = await manager.detectAll()
    const model = await manager.getModelStatus()
    const headers = token ? { 'x-management-token': token } : {}
    const authorized = await fetch(`${consoleInfo.url}api/management/model`, { headers })
    const authorizedText = await authorized.text()
    const unauthorized = await fetch(`${consoleInfo.url}api/management/runtimes`)
    const detail = await (await fetch(`${consoleInfo.url}api/management/runtimes/claude-code`, { headers })).json()
    report.ok = true
    report.summary = snapshot.summary
    report.runtimes = snapshot.runtimes.map((r) => ({
      id: r.id, name: r.name, status: r.status, ready: r.ready, version: r.version,
      executablePath: r.cli.executablePath, executableSource: r.cli.source,
      authentication: r.authentication, driver: r.driver,
      modelCompatibility: { status: r.model.compatibility.status, compatible: r.model.compatibility.compatible, adapterVerified: r.model.compatibility.adapterVerified, reasons: r.model.compatibility.reasons },
      config: r.config,
    }))
    report.model = model
    report.consoleHttp = {
      authorizedStatus: authorized.status,
      authorizedHasToken: authorizedText.includes(token && token.length > 0 ? token : '__no_token__'),
      unauthorizedStatus: unauthorized.status,
      detailStatus: detail.id === 'claude-code' ? 200 : 404,
    }
    report.consoleHttp.authorizedLeaksSecret = /sk-[A-Za-z0-9_-]{8,}/.test(authorizedText)
  } catch (error) {
    report.error = { code: error?.code, message: error?.message ?? String(error) }
  }
  fs.writeFileSync(reportPath, JSON.stringify(report, null, 2) + '\n')
  // Cordis treats a plugin apply return value as an effect; return nothing.
}
