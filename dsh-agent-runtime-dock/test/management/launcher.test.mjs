import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  RuntimeLauncher,
  buildSanitizedChildEnv,
  redactText,
} from '../../src/management/runtime-launcher.mjs'
import { RuntimeManagementError } from '../../src/management/errors.mjs'

function tmpDir(prefix = 'dsh-m2-launcher-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix))
}

function writeScript(dir, name, source) {
  const file = path.join(dir, name)
  fs.writeFileSync(file, source)
  return file
}

function makeAdapter(secretEnvName = 'DSH_RUNTIME_MODEL_KEY') {
  return {
    id: 'fake-adapter',
    runtimeId: 'fake',
    requiresTempDir: true,
    buildLaunchConfig(config, { secretValue, tempDir, allowUnverified }) {
      const file = path.join(tempDir, 'runtime-config.json')
      const generated = { model: `${config.providerId}/${config.modelId}`, endpoint: config.endpoint, allowUnverified: Boolean(allowUnverified) }
      return {
        args: ['--model', config.modelId],
        env: {
          DSH_TEST_CONFIG: file,
          ...(secretValue === undefined ? {} : { [secretEnvName]: secretValue }),
          DSH_MODEL_ID: config.modelId,
        },
        files: [{ path: file, content: JSON.stringify(generated) + '\n', mode: 0o600 }],
        appliedParameters: [{ name: 'maxTokens', support: 'mapped', target: 'test' }],
        unsupportedParameters: [],
        warnings: [],
        generatedConfig: generated,
      }
    },
  }
}

function baseModel(overrides = {}) {
  return {
    providerId: 'deepseek-official',
    modelId: 'deepseek-flash',
    endpoint: 'http://127.0.0.1:4000/v1',
    credentials: { source: 'dsh', secretRef: 'DEEPSEEK_API_KEY', configured: true },
    parameters: { maxTokens: 100 },
    source: { configId: 'llm-deepseek:$', revision: 'r1' },
    ...overrides,
  }
}

test('sanitized child env strips ambient secrets and keeps non-secret runtime variables', () => {
  const env = {
    PATH: '/usr/bin',
    HOME: '/home/test',
    DEEPSEEK_API_KEY: 'sk-ambient-secret',
    ANTHROPIC_AUTH_TOKEN: 'ambient-token',
    MY_SECRET: 'ambient-secret-2',
    HTTP_PROXY: 'http://127.0.0.1:7890',
    RANDOM_UNLISTED: 'drop-me',
  }
  const sanitized = buildSanitizedChildEnv(env, 'linux')
  assert.equal(sanitized.PATH, '/usr/bin')
  assert.equal(sanitized.HOME, '/home/test')
  assert.equal(sanitized.HTTP_PROXY, 'http://127.0.0.1:7890')
  assert.equal('DEEPSEEK_API_KEY' in sanitized, false)
  assert.equal('ANTHROPIC_AUTH_TOKEN' in sanitized, false)
  assert.equal('MY_SECRET' in sanitized, false)
  assert.equal('RANDOM_UNLISTED' in sanitized, false)
  assert.match(redactText('token=sk-1234567890abcdef Bearer abcdefghijklmnop'), /\[REDACTED\]/)
  assert.equal(redactText('secret=my-secret-value', ['my-secret-value']), 'secret=[REDACTED]')
})

test('RuntimeLauncher: isolated temp config, env injection, secret never in argv/file, output redaction, cleanup', async () => {
  const dir = tmpDir()
  const tempRoot = path.join(dir, 'launch-tmp')
  try {
    const script = writeScript(dir, 'fake-cli.mjs', `
      import fs from 'node:fs'
      const cfg = process.env.DSH_TEST_CONFIG
      const secret = process.env.DSH_RUNTIME_MODEL_KEY
      console.log(JSON.stringify({
        argv: process.argv.slice(2),
        configExists: Boolean(cfg && fs.existsSync(cfg)),
        configText: cfg ? fs.readFileSync(cfg, 'utf8') : '',
        secretLength: secret ? secret.length : 0,
        envLeak: process.env.MY_SECRET ?? null,
        model: process.env.DSH_MODEL_ID,
        custom: process.env.CUSTOM_RUNTIME_FLAG ?? null,
        deliberateLeak: secret,
      }))
    `)
    const launcher = new RuntimeLauncher({ tempRoot })
    const adapter = makeAdapter()
    const spec = launcher.prepareLaunch({
      runtimeId: 'fake',
      executable: process.execPath,
      adapter,
      modelConfig: baseModel(),
      secretValue: 'sk-very-secret-value-123456',
      runtimeConfig: { extraArgs: [script], envOverrides: { CUSTOM_RUNTIME_FLAG: 'yes' } },
      env: { ...process.env, MY_SECRET: 'ambient-secret-value' },
    })
    assert.equal(spec.tempDir.startsWith(tempRoot), true)
    assert.equal(spec.args[0], script)
    assert.deepEqual(spec.args.slice(1), ['--model', 'deepseek-flash'])
    assert.equal(spec.env.MY_SECRET, undefined)
    assert.equal(spec.env.CUSTOM_RUNTIME_FLAG, 'yes')
    assert.equal(spec.env.DSH_RUNTIME_MODEL_KEY, 'sk-very-secret-value-123456')
    assert.equal(JSON.stringify(spec.args).includes('sk-very-secret-value-123456'), false)
    assert.equal(fs.existsSync(spec.env.DSH_TEST_CONFIG), true)
    assert.equal(fs.readFileSync(spec.env.DSH_TEST_CONFIG, 'utf8').includes('sk-very-secret-value-123456'), false)

    const result = await launcher.runOnce(spec, { timeoutMs: 10_000 })
    assert.equal(result.ok, true, JSON.stringify(result))
    assert.equal(result.timedOut, false)
    const parsed = JSON.parse(result.stdout.trim())
    assert.deepEqual(parsed.argv, ['--model', 'deepseek-flash'])
    assert.equal(parsed.configExists, true)
    assert.equal(parsed.configText.includes('deepseek-official/deepseek-flash'), true)
    assert.equal(parsed.configText.includes('sk-very-secret-value-123456'), false)
    assert.equal(parsed.secretLength, 'sk-very-secret-value-123456'.length)
    assert.equal(parsed.envLeak, null, 'ambient MY_SECRET must be stripped from the child env')
    assert.equal(parsed.model, 'deepseek-flash')
    assert.equal(parsed.custom, 'yes')
    assert.equal(parsed.deliberateLeak, '[REDACTED]')
    assert.equal(result.stdout.includes('sk-very-secret-value-123456'), false)
    assert.equal(fs.existsSync(spec.tempDir), false, 'temp dir must be cleaned after process exit')
    assert.equal(launcher.active.size, 0)
    launcher.dispose()
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('RuntimeLauncher: secret in argv or temp file is refused before spawn; adapter errors clean temp dir', () => {
  const dir = tmpDir()
  const tempRoot = path.join(dir, 'tmp')
  try {
    const launcher = new RuntimeLauncher({ tempRoot })
    const secret = 'sk-forbidden-secret-123456'
    const badArgAdapter = {
      requiresTempDir: false,
      buildLaunchConfig() { return { args: ['--key', secret], env: {}, files: [] } },
    }
    assert.throws(
      () => launcher.prepareLaunch({ runtimeId: 'fake', executable: process.execPath, adapter: badArgAdapter, modelConfig: baseModel(), secretValue: secret, runtimeConfig: {}, env: process.env }),
      (e) => e instanceof RuntimeManagementError && e.code === 'LAUNCH_FAILED',
    )
    const badFileAdapter = {
      requiresTempDir: true,
      buildLaunchConfig(config, { secretValue, tempDir }) {
        return { args: [], env: {}, files: [{ path: path.join(tempDir, 'leak.txt'), content: `key=${secretValue}` }] }
      },
    }
    assert.throws(
      () => launcher.prepareLaunch({ runtimeId: 'fake', executable: process.execPath, adapter: badFileAdapter, modelConfig: baseModel(), secretValue: secret, runtimeConfig: {}, env: process.env }),
      (e) => e.code === 'LAUNCH_FAILED',
    )
    assert.equal(launcher.tempDirs.size, 0, 'temp dir cleaned when adapter config is rejected')

    const throwAdapter = {
      requiresTempDir: true,
      buildLaunchConfig() { throw new Error('adapter boom') },
    }
    assert.throws(() => launcher.prepareLaunch({ runtimeId: 'fake', executable: process.execPath, adapter: throwAdapter, modelConfig: baseModel(), runtimeConfig: {}, env: process.env }), /adapter boom/)
    assert.equal(launcher.tempDirs.size, 0)

    // Adapter returning a relative file path works and stays inside tempDir.
    const linkScript = writeScript(dir, 'echo-env.mjs', "console.log(process.env.DSH_RUNTIME_MODEL_KEY ? 'present' : 'absent')")
    const relativeAdapter = {
      requiresTempDir: true,
      buildLaunchConfig(config, { tempDir }) {
        return { args: [], env: { DSH_TEST_CONFIG: path.join(tempDir, 'rel.txt') }, files: [{ path: path.join(tempDir, 'rel.txt'), content: 'ok' }] }
      },
    }
    const spec = launcher.prepareLaunch({
      runtimeId: 'fake', executable: process.execPath, adapter: relativeAdapter,
      modelConfig: baseModel(), secretValue: 'sk-relative-secret', runtimeConfig: { extraArgs: [linkScript] }, env: process.env,
    })
    assert.equal(fs.existsSync(path.join(spec.tempDir, 'rel.txt')), true)
    launcher.cleanupSpec(spec)
    assert.equal(fs.existsSync(spec.tempDir), false)
    launcher.dispose()
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('RuntimeLauncher: timeout kills process, cleans temp files, reports timedOut; dispose stops active process', async () => {
  const dir = tmpDir()
  const tempRoot = path.join(dir, 'tmp')
  try {
    const launcher = new RuntimeLauncher({ tempRoot })
    const sleepScript = writeScript(dir, 'sleep.mjs', `
      console.log('started')
      setTimeout(() => {}, 10000)
    `)
    const adapter = makeAdapter()
    const spec = launcher.prepareLaunch({
      runtimeId: 'fake', executable: process.execPath, adapter, modelConfig: baseModel(),
      secretValue: 'sk-timeout-secret', runtimeConfig: { extraArgs: [sleepScript] }, env: process.env,
    })
    const started = Date.now()
    const result = await launcher.runOnce(spec, { timeoutMs: 200 })
    assert.equal(result.ok, false)
    assert.equal(result.timedOut, true)
    assert.ok(Date.now() - started < 5000)
    assert.equal(fs.existsSync(spec.tempDir), false)
    assert.equal(launcher.active.size, 0)

    // dispose kills an active process and cleans its temp dir.
    const spec2 = launcher.prepareLaunch({
      runtimeId: 'fake', executable: process.execPath, adapter, modelConfig: baseModel(),
      secretValue: 'sk-dispose-secret', runtimeConfig: { extraArgs: [sleepScript] }, env: process.env,
    })
    const handle = launcher.launch(spec2, { timeoutMs: 10_000 })
    await new Promise((resolve) => handle.child.stdout.once('data', resolve))
    const tempDir2 = spec2.tempDir
    launcher.dispose()
    const result2 = await handle.exited
    assert.equal(result2.ok, false)
    assert.equal(fs.existsSync(tempDir2), false)
    assert.equal(launcher.active.size, 0)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('RuntimeLauncher: stdin defaults to closed/ignore (OpenCode 2.6.7 hangs on open pipe); stdin pipe is opt-in', async () => {
  const dir = tmpDir()
  const launcher = new RuntimeLauncher({ tempRoot: path.join(dir, 'tmp') })
  try {
    const script = writeScript(dir, 'stdin-check.mjs', "console.log('ok')")
    const makeSpec = () => launcher.prepareLaunch({
      runtimeId: 'fake', executable: process.execPath, adapter: { requiresTempDir: false, buildLaunchConfig: () => ({ args: [script], env: {}, files: [] }) },
      modelConfig: baseModel(), runtimeConfig: {}, env: process.env,
    })
    const defaultHandle = launcher.launch(makeSpec(), { timeoutMs: 5000 })
    assert.equal(defaultHandle.child.stdin, null)
    const defaultResult = await defaultHandle.exited
    assert.equal(defaultResult.ok, true)
    const pipeHandle = launcher.launch(makeSpec(), { timeoutMs: 5000, stdin: 'pipe' })
    assert.ok(pipeHandle.child.stdin)
    pipeHandle.child.stdin.end()
    const pipeResult = await pipeHandle.exited
    assert.equal(pipeResult.ok, true)
    launcher.dispose()
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('RuntimeLauncher: missing executable fails through exit result/cleanup; Windows .cmd shim with spaces works', async () => {
  const dir = tmpDir()
  const tempRoot = path.join(dir, 'tmp')
  try {
    const launcher = new RuntimeLauncher({ tempRoot })
    const adapter = makeAdapter()
    const missing = launcher.prepareLaunch({
      runtimeId: 'fake', executable: path.join(dir, 'does-not-exist.exe'), adapter, modelConfig: baseModel(),
      secretValue: 'sk-missing-secret', runtimeConfig: {}, env: process.env,
    })
    const result = await launcher.runOnce(missing, { timeoutMs: 5000 })
    assert.equal(result.ok, false)
    assert.ok(result.error !== undefined || result.code !== 0)
    assert.equal(fs.existsSync(missing.tempDir), false)

    if (process.platform === 'win32') {
      const script = writeScript(dir, 'args.mjs', "console.log(JSON.stringify(process.argv.slice(2)))")
      const shim = path.join(dir, 'cli with space.cmd')
      fs.writeFileSync(shim, `@echo off\r\n"${process.execPath}" "${script}" %*\r\n`)
      const spec = {
        runtimeId: 'fake', executable: shim,
        args: ['arg with space', '--flag', 'a&b'],
        env: buildSanitizedChildEnv(process.env, 'win32'),
        cleanupPaths: [], secrets: [],
      }
      const shimResult = await launcher.runOnce(spec, { timeoutMs: 10_000 })
      assert.equal(shimResult.ok, true, JSON.stringify(shimResult))
      assert.deepEqual(JSON.parse(shimResult.stdout.trim()), ['arg with space', '--flag', 'a&b'])
    }
    launcher.dispose()
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})
