import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import {
  DEFAULT_RUNTIME_DEFINITIONS,
  JsonRuntimeConfigStore,
  RuntimeRegistry,
  isReservedRuntimeArg,
  isReservedRuntimeEnvName,
} from '../../src/management/runtime-registry.mjs'
import {
  buildSpawnSpec,
  detectRuntimeCli,
  discoverRuntime,
  parseCliVersion,
  runCliProbe,
  splitPathList,
  windowsGlobalDirectories,
} from '../../src/management/cli-discovery.mjs'
import {
  RUNTIME_STATUS,
  evaluateRuntimeHealth,
  summarizeRuntimes,
} from '../../src/management/health.mjs'
import { RuntimeManagementError } from '../../src/management/errors.mjs'

function tmpDir(prefix = 'dsh-m2-reg-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix))
}

function writeFile(file, content = '') {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, content)
  return file
}

test('RuntimeRegistry: default three runtimes, config validation, no model fields, persistence', () => {
  const dir = tmpDir()
  try {
    const storeFile = path.join(dir, 'runtimes.json')
    const registry = new RuntimeRegistry({ configStore: new JsonRuntimeConfigStore(storeFile) })
    assert.equal(DEFAULT_RUNTIME_DEFINITIONS.length, 3)
    assert.deepEqual(registry.list().map((r) => r.id), ['claude-code', 'opencode', 'pi'])
    const opencode = registry.snapshot('opencode')
    assert.equal(opencode.driverId, 'opencode')
    assert.equal(opencode.runtimeMode, 'cli')
    assert.ok(opencode.supportedModes.includes('server'))
    assert.equal(opencode.config.enabled, true)

    const updated = registry.updateConfig('opencode', {
      customPath: 'C:/tools/opencode.cmd',
      timeoutMs: 5000,
      extraArgs: ['--verbose', '--permission-mode', 'plan'],
      envOverrides: { HTTP_PROXY: 'http://127.0.0.1:7890', NO_COLOR: '1' },
      autoDetectUpdates: false,
    })
    assert.equal(updated.customPath, 'C:/tools/opencode.cmd')
    assert.equal(updated.timeoutMs, 5000)
    assert.deepEqual(updated.envOverrides, { HTTP_PROXY: 'http://127.0.0.1:7890', NO_COLOR: '1' })

    // Forbidden model/credential overrides.
    for (const patch of [
      { model: 'x' },
      { provider: 'x' },
      { endpoint: 'http://x' },
      { baseURL: 'http://x' },
      { apiKey: 'secret' },
      { apiKeyEnv: 'X' },
      { secretRef: 'X' },
      { temperature: 0.2 },
    ]) {
      assert.throws(
        () => registry.updateConfig('opencode', patch),
        (error) => error instanceof RuntimeManagementError && error.code === 'RUNTIME_CONFIG_FORBIDDEN',
      )
    }
    for (const env of [
      { OPENAI_API_KEY: 'x' },
      { ANTHROPIC_BASE_URL: 'http://x' },
      { DEEPSEEK_API_KEY: 'x' },
      { OPENCODE_MODEL: 'x' },
      { CLAUDE_CONFIG_DIR: 'C:/x' },
      { MY_TOKEN: 'x' },
      { PROVIDER: 'x' },
    ]) {
      assert.throws(() => registry.updateConfig('opencode', { envOverrides: env }), (e) => e.code === 'RUNTIME_CONFIG_FORBIDDEN')
    }
    for (const arg of ['--model', '--model=x', '--provider', '--provider=x', '-m', '--config', '--api-key', '--base-url', '--endpoint']) {
      assert.throws(() => registry.updateConfig('opencode', { extraArgs: [arg] }), (e) => e.code === 'RUNTIME_CONFIG_FORBIDDEN')
    }
    assert.equal(isReservedRuntimeEnvName('OPENAI_API_KEY'), true)
    assert.equal(isReservedRuntimeEnvName('HTTP_PROXY'), false)
    assert.equal(isReservedRuntimeArg('--model=x'), true)
    assert.equal(isReservedRuntimeArg('--verbose'), false)
    assert.throws(() => registry.updateConfig('unknown', { enabled: false }), (e) => e.code === 'RUNTIME_UNKNOWN')
    assert.throws(() => registry.updateConfig('opencode', { timeoutMs: 1 }), (e) => e.code === 'RUNTIME_CONFIG_FORBIDDEN')
    assert.throws(() => registry.updateConfig('opencode', { unexpected: 1 }), (e) => e.code === 'RUNTIME_CONFIG_FORBIDDEN')

    registry.recordDetection('opencode', {
      runtimeId: 'opencode', found: true, selectedPath: 'C:/tools/opencode.cmd', selectedSource: 'custom',
      candidates: [], duplicates: [], searchedDirs: [], warnings: [], errors: [], supported: true,
    })
    const persisted = JSON.parse(fs.readFileSync(storeFile, 'utf8'))
    assert.equal(persisted.runtimes.opencode.customPath, 'C:/tools/opencode.cmd')
    assert.equal(persisted.runtimes.opencode.knownPath, 'C:/tools/opencode.cmd')
    assert.equal('model' in persisted.runtimes.opencode, false)
    assert.equal('apiKey' in persisted.runtimes.opencode, false)

    const reloaded = new RuntimeRegistry({ configStore: new JsonRuntimeConfigStore(storeFile) })
    assert.equal(reloaded.getConfig('opencode').customPath, 'C:/tools/opencode.cmd')
    assert.equal(reloaded.getConfig('opencode').timeoutMs, 5000)
    assert.equal(reloaded.getConfig('opencode').knownPath, 'C:/tools/opencode.cmd')
    registry.setEnabled('pi', false)
    assert.equal(registry.getConfig('pi').enabled, false)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('CLI discovery: PATH, custom path, Windows global dirs, .cmd/.ps1 handling, duplicates and realpath dedup', () => {
  const dir = tmpDir()
  try {
    const runtime = DEFAULT_RUNTIME_DEFINITIONS.find((r) => r.id === 'opencode')
    const cliFile = process.platform === 'win32' ? 'opencode.cmd' : 'opencode'
    const env = {
      PATH: [path.join(dir, 'bin1'), path.join(dir, 'bin2')].join(path.delimiter),
      APPDATA: path.join(dir, 'AppData', 'Roaming'),
      LOCALAPPDATA: path.join(dir, 'AppData', 'Local'),
      USERPROFILE: path.join(dir, 'home'),
    }

    // 1) not installed
    const missing = discoverRuntime({ runtime, env, platform: process.platform })
    assert.equal(missing.found, false)
    assert.equal(missing.selectedPath, undefined)
    assert.equal(missing.candidates.length, 0)

    // 2) custom path wins, PATH candidate becomes duplicate
    const custom = writeFile(path.join(dir, 'custom', cliFile), '@echo off\r\n')
    const bin2 = writeFile(path.join(dir, 'bin2', cliFile), '#!/bin/sh\necho 1.0.0\n')
    const found = discoverRuntime({ runtime, config: { customPath: custom }, env, platform: process.platform })
    assert.equal(found.found, true)
    assert.equal(found.selectedSource, 'custom')
    assert.equal(found.selectedPath, path.resolve(custom))
    assert.equal(found.candidates.length, 2)
    assert.equal(found.duplicates.length, 1)
    assert.equal(found.duplicates[0].path, path.resolve(bin2))

    // 3) missing custom path warns and falls back to PATH; registry knownPath is considered
    const fallback = discoverRuntime({ runtime, config: { customPath: path.join(dir, 'nope.cmd') }, env, platform: process.platform })
    assert.equal(fallback.found, true)
    assert.equal(fallback.selectedSource, 'path')
    assert.ok(fallback.warnings.some((w) => w.code === 'CUSTOM_PATH_NOT_FOUND'))
    const knownFile = writeFile(path.join(dir, 'known', cliFile), '#!/bin/sh\n')
    const fromRegistry = discoverRuntime({ runtime, config: { knownPath: knownFile }, env: { PATH: '' }, platform: process.platform })
    assert.equal(fromRegistry.found, true)
    assert.equal(fromRegistry.selectedSource, 'registry')
    assert.equal(fromRegistry.selectedPath, path.resolve(knownFile))

    // 4) Windows: .exe/.cmd discovered, .ps1 alone is ignored; npm/pnpm global dirs searched.
    const winEnv = {
      PATH: path.join(dir, 'winbin'),
      PATHEXT: '.COM;.EXE;.BAT;.CMD',
      APPDATA: path.join(dir, 'AppData', 'Roaming'),
      LOCALAPPDATA: path.join(dir, 'AppData', 'Local'),
      USERPROFILE: path.join(dir, 'home'),
    }
    writeFile(path.join(winEnv.PATH, 'opencode.ps1'), 'Write-Output 1.0.0')
    const onlyPs1 = discoverRuntime({ runtime, env: winEnv, platform: 'win32' })
    assert.equal(onlyPs1.found, false)
    const ps1Custom = discoverRuntime({ runtime, config: { customPath: path.join(winEnv.PATH, 'opencode.ps1') }, env: winEnv, platform: 'win32' })
    assert.equal(ps1Custom.found, false)
    assert.ok(ps1Custom.warnings.some((w) => w.code === 'CUSTOM_PATH_UNSUPPORTED'))

    const npmShim = writeFile(path.join(winEnv.APPDATA, 'npm', 'opencode.cmd'), '@echo off\r\n')
    const pnpmShim = writeFile(path.join(winEnv.LOCALAPPDATA, 'pnpm', 'opencode.exe'), 'fake')
    const winFound = discoverRuntime({ runtime, env: winEnv, platform: 'win32' })
    assert.equal(winFound.found, true)
    assert.equal(winFound.candidates.length, 2)
    assert.deepEqual(winFound.candidates.map((c) => c.source).sort(), ['npm-global', 'pnpm-global'])
    assert.ok(winFound.candidates.some((c) => path.resolve(c.path) === path.resolve(npmShim)))
    assert.ok(winFound.candidates.some((c) => path.resolve(c.path) === path.resolve(pnpmShim)))
    assert.equal(winFound.duplicates.length, 1)
    assert.ok(windowsGlobalDirectories(winEnv, 'win32').some((d) => d.path.endsWith(path.join('AppData', 'Roaming', 'npm'))))
    assert.deepEqual(splitPathList('a;b', 'win32'), ['a', 'b'])
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('CLI probe: real process run, .cmd shim, timeout, failure, version parsing', async () => {
  const dir = tmpDir()
  try {
    assert.equal(parseCliVersion('v1.2.3-beta.1 (build)'), '1.2.3-beta.1')
    assert.equal(parseCliVersion('no version here'), undefined)

    // Direct executable: the Node running this test.
    const direct = await runCliProbe({
      executable: process.execPath,
      args: ['-e', "console.log('tool 2.3.4')"],
      env: process.env,
      platform: process.platform,
      timeoutMs: 10_000,
    })
    assert.equal(direct.ok, true)
    assert.equal(parseCliVersion(direct.stdout), '2.3.4')

    // Failing probe.
    const failed = await runCliProbe({
      executable: process.execPath,
      args: ['-e', 'process.exit(7)'],
      env: process.env,
      platform: process.platform,
    })
    assert.equal(failed.ok, false)
    assert.equal(failed.code, 7)

    // Timeout.
    const slow = await runCliProbe({
      executable: process.execPath,
      args: ['-e', 'setTimeout(() => {}, 5000)'],
      env: process.env,
      platform: process.platform,
      timeoutMs: 150,
    })
    assert.equal(slow.ok, false)
    assert.equal(slow.timedOut, true)

    // Probe env is allowlisted: a fake secret in the parent env must not reach the child.
    const envProbe = await runCliProbe({
      executable: process.execPath,
      args: ['-e', "console.log('DSH_TEST_SECRET=' + (process.env.DSH_TEST_SECRET ?? 'absent'))"],
      env: { ...process.env, DSH_TEST_SECRET: 'super-secret-value' },
      platform: process.platform,
    })
    assert.equal(envProbe.ok, true)
    assert.match(envProbe.stdout, /DSH_TEST_SECRET=absent/)

    if (process.platform === 'win32') {
      const cmdFile = writeFile(
        path.join(dir, 'fake cli.cmd'),
        `@echo off\r\n"${process.execPath}" -e "console.log('fakecli 1.2.3')"\r\n`,
      )
      const spec = buildSpawnSpec(cmdFile, ['--version'], { platform: 'win32', env: process.env })
      assert.match(spec.command.toLowerCase(), /cmd\.exe$/)
      assert.equal(spec.windowsVerbatimArguments, true)
      const shim = await runCliProbe({ executable: cmdFile, args: ['--version'], env: process.env, platform: 'win32', timeoutMs: 10_000 })
      assert.equal(shim.ok, true, JSON.stringify(shim))
      assert.equal(parseCliVersion(shim.stdout), '1.2.3')

      const exeSpec = buildSpawnSpec('C:/tools/opencode.exe', ['--version'], { platform: 'win32', env: process.env })
      assert.equal(exeSpec.command, 'C:/tools/opencode.exe')
      assert.equal(exeSpec.windowsVerbatimArguments, false)
    }

    // detectRuntimeCli: not-found path executes no probe.
    let probeCalls = 0
    const runtime = DEFAULT_RUNTIME_DEFINITIONS.find((r) => r.id === 'opencode')
    const none = await detectRuntimeCli({
      runtime, env: { PATH: path.join(dir, 'empty') }, platform: process.platform,
      runProbe: async () => { probeCalls += 1; return { ok: true, stdout: '1.0.0', stderr: '' } },
    })
    assert.equal(none.discovery.found, false)
    assert.equal(probeCalls, 0)

    // detectRuntimeCli with runProbe returning undefined (discovery-only mode).
    const fake = writeFile(path.join(dir, 'bin', process.platform === 'win32' ? 'opencode.cmd' : 'opencode'), 'x')
    const discoveryOnly = await detectRuntimeCli({
      runtime, env: { PATH: path.dirname(fake) }, platform: process.platform,
      runProbe: () => undefined,
    })
    assert.equal(discoveryOnly.discovery.found, true)
    assert.equal(discoveryOnly.probe, undefined)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('Runtime health state machine separates install, executable, version, auth and model compatibility', () => {
  const runtime = { id: 'opencode', name: 'OpenCode', minVersion: '2.0.0' }
  const found = { found: true, selectedPath: '/bin/opencode', selectedSource: 'path', executableKind: 'binary', candidates: [], duplicates: [], searchedDirs: [], warnings: [], errors: [] }
  const okProbe = { ok: true, code: 0, stdout: 'opencode 2.1.0', stderr: '' }
  const readyModel = { status: 'compatible', compatible: true, adapterVerified: true, reasons: [] }

  const notInstalled = evaluateRuntimeHealth({ runtime, discovery: { found: false }, now: () => 1 })
  assert.equal(notInstalled.status, RUNTIME_STATUS.NOT_INSTALLED)
  assert.equal(notInstalled.ready, false)

  const detected = evaluateRuntimeHealth({ runtime, discovery: found, probe: undefined, now: () => 1 })
  assert.equal(detected.status, RUNTIME_STATUS.DETECTED)
  assert.equal(detected.lastCheckedAt, 1)

  const probeFail = evaluateRuntimeHealth({ runtime, discovery: found, probe: { ok: false, code: 1, error: { code: 'EACCES', message: 'cannot execute' } }, now: () => 1 })
  assert.equal(probeFail.status, RUNTIME_STATUS.RUNTIME_ERROR)

  const oldVersion = evaluateRuntimeHealth({ runtime, discovery: found, probe: okProbe, version: '1.9.9', auth: 'authenticated', model: readyModel, driverRegistered: true })
  assert.equal(oldVersion.status, RUNTIME_STATUS.VERSION_INCOMPATIBLE)

  const noVersion = evaluateRuntimeHealth({ runtime, discovery: found, probe: okProbe, version: undefined, auth: 'authenticated', model: readyModel, driverRegistered: true })
  assert.equal(noVersion.status, RUNTIME_STATUS.DETECTED)

  const authRequired = evaluateRuntimeHealth({ runtime, discovery: found, probe: okProbe, version: '2.1.0', auth: 'required', model: readyModel, driverRegistered: true })
  assert.equal(authRequired.status, RUNTIME_STATUS.AUTHENTICATION_REQUIRED)

  const modelBad = evaluateRuntimeHealth({
    runtime, discovery: found, probe: okProbe, version: '2.1.0', auth: 'authenticated', driverRegistered: true,
    model: { status: 'incompatible', compatible: false, adapterVerified: true, reasons: [{ code: 'CHECK_ENDPOINT', message: 'bad endpoint' }] },
  })
  assert.equal(modelBad.status, RUNTIME_STATUS.MODEL_INCOMPATIBLE)
  assert.equal(modelBad.ready, false)

  const adapterUnverified = evaluateRuntimeHealth({
    runtime, discovery: found, probe: okProbe, version: '2.1.0', auth: 'authenticated', driverRegistered: true,
    model: { status: 'compatible', compatible: true, adapterVerified: false, unverifiedReason: 'spike only', reasons: [] },
  })
  assert.equal(adapterUnverified.status, RUNTIME_STATUS.DETECTED)
  assert.ok(adapterUnverified.reasons.some((r) => r.code === 'MODEL_ADAPTER_UNVERIFIED'))

  const modelPending = evaluateRuntimeHealth({ runtime, discovery: found, probe: okProbe, version: '2.1.0', auth: 'authenticated', model: { status: 'pending', reasons: [] }, driverRegistered: true })
  assert.equal(modelPending.status, RUNTIME_STATUS.DETECTED)

  const authUnknown = evaluateRuntimeHealth({ runtime, discovery: found, probe: okProbe, version: '2.1.0', auth: 'unknown', model: readyModel, driverRegistered: true })
  assert.equal(authUnknown.status, RUNTIME_STATUS.AUTHENTICATION_UNKNOWN)
  assert.equal(authUnknown.ready, false)

  const driverMissing = evaluateRuntimeHealth({ runtime, discovery: found, probe: okProbe, version: '2.1.0', auth: 'authenticated', model: readyModel, driverRegistered: false })
  assert.equal(driverMissing.status, RUNTIME_STATUS.DETECTED)
  assert.ok(driverMissing.reasons.some((r) => r.code === 'DRIVER_NOT_REGISTERED'))

  const ready = evaluateRuntimeHealth({ runtime, discovery: found, probe: okProbe, version: '2.1.0', auth: 'authenticated', model: readyModel, driverRegistered: true, now: () => 9 })
  assert.equal(ready.status, RUNTIME_STATUS.READY)
  assert.equal(ready.ready, true)
  assert.equal(ready.checks.authentication.ok, true)
  assert.equal(ready.checks.model.status, 'compatible')

  const summary = summarizeRuntimes([notInstalled, ready, authUnknown])
  assert.deepEqual(summary, { runtimes: 3, available: 2, ready: 1, pending: 2 })
})
