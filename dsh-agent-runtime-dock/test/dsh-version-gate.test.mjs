import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath, pathToFileURL } from 'node:url'
import {
  DSH_COMPAT_RANGE,
  DSH_CORE_PACKAGE,
  DshHostVersionError,
  assertDshHostCompatible,
  inspectDshCompatibility,
  resolveHostDshVersion,
} from '../src/dsh-compat.mjs'
import { satisfiesRange } from '../src/protocol.mjs'

function writePackage(dir, manifest) {
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify(manifest))
}

test('DSH compatibility range: accepts 0.4.x and rejects 0.3, older, and 0.5 prereleases', () => {
  for (const version of ['0.4.0-rc.1', '0.4.0-rc.2', '0.4.0', '0.4.1-rc.1', '0.4.9']) {
    assert.equal(satisfiesRange(version, DSH_COMPAT_RANGE), true, version)
  }
  for (const version of ['0.2.9', '0.3.0-rc.5', '0.3.0', '0.3.9', '0.4.0-0', '0.4.0-alpha.3', '0.5.0-0', '0.5.0', '1.0.0']) {
    assert.equal(satisfiesRange(version, DSH_COMPAT_RANGE), false, version)
  }
})

test('package metadata declares the same DSH compatibility range', () => {
  const manifest = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
  for (const name of [
    '@deepseek-ai/dsh-agent-loop',
    '@deepseek-ai/dsh-llm',
    '@deepseek-ai/dsh-session-store',
  ]) {
    assert.equal(manifest.peerDependencies[name], DSH_COMPAT_RANGE, name)
  }
})

test('assertDshHostCompatible accepts in-range versions and fails closed otherwise', () => {
  assert.equal(inspectDshCompatibility({ hostVersion: '0.4.0-rc.1' }).compatible, true)
  assert.equal(inspectDshCompatibility({ hostVersion: '0.4.0' }).compatible, true)

  const outOfRange = inspectDshCompatibility({ hostVersion: '0.3.0-rc.5' })
  assert.equal(outOfRange.compatible, false)
  assert.equal(outOfRange.reason, 'out-of-range')

  assert.throws(
    () => assertDshHostCompatible({ hostVersion: '0.5.0' }),
    (error) =>
      error instanceof DshHostVersionError &&
      error.code === 'DSH_VERSION_UNSUPPORTED' &&
      error.details.hostVersion === '0.5.0' &&
      error.details.range === DSH_COMPAT_RANGE,
  )

  assert.throws(
    () => assertDshHostCompatible({
      env: {},
      resourcesPath: undefined,
      resolveEntry: () => { throw new Error('missing host package') },
    }),
    (error) =>
      error instanceof DshHostVersionError &&
      error.code === 'DSH_VERSION_UNKNOWN' &&
      error.details.packageName === DSH_CORE_PACKAGE,
  )

  assert.throws(
    () => assertDshHostCompatible({ hostVersion: 'not-a-version' }),
    (error) => error instanceof DshHostVersionError && error.code === 'DSH_VERSION_UNKNOWN',
  )
})

test('resolveHostDshVersion prefers the running host install root', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-compat-host-'))
  try {
    const installDir = path.join(root, 'app.asar', 'dsh', 'node_modules', '@deepseek-ai', 'dsh')
    const packageDir = path.join(path.dirname(installDir), 'dsh-agent-loop')
    writePackage(packageDir, { name: DSH_CORE_PACKAGE, version: '0.3.5' })

    const resolved = resolveHostDshVersion({
      env: { DSH_INSTALL_DIR: installDir },
      resourcesPath: undefined,
      resolveEntry: () => { throw new Error('host install result must win') },
    })
    assert.equal(resolved.version, '0.3.5')
    assert.equal(resolved.source, 'host-install')
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('resolveHostDshVersion falls back to the resolved module package version', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-compat-resolved-'))
  try {
    const packageDir = path.join(root, 'node_modules', '@deepseek-ai', 'dsh-agent-loop')
    writePackage(packageDir, { name: DSH_CORE_PACKAGE, version: '0.3.2' })
    const entryPath = path.join(packageDir, 'lib', 'index.js')
    fs.mkdirSync(path.dirname(entryPath), { recursive: true })
    fs.writeFileSync(entryPath, 'export const AgentLoop = class {}\n')

    const resolved = resolveHostDshVersion({
      env: {},
      resourcesPath: undefined,
      resolveEntry: (specifier) => {
        assert.equal(specifier, DSH_CORE_PACKAGE)
        return pathToFileURL(entryPath).href
      },
    })
    assert.equal(resolved.version, '0.3.2')
    assert.equal(resolved.source, 'resolved-module')
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('plugin apply is rejected before loading any DSH-dependent code when the host is out of range', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-compat-apply-'))
  try {
    const installDir = path.join(root, 'app.asar', 'dsh', 'node_modules', '@deepseek-ai', 'dsh')
    const packageDir = path.join(path.dirname(installDir), 'dsh-agent-loop')
    writePackage(packageDir, { name: DSH_CORE_PACKAGE, version: '0.3.0-rc.5' })

    const indexUrl = pathToFileURL(fileURLToPath(new URL('../src/index.mjs', import.meta.url))).href
    const script = `
      const calls = []
      const mod = await import(${JSON.stringify(indexUrl)})
      try {
        await mod.apply({ provide(name) { calls.push(name) } })
        console.log(JSON.stringify({ loaded: true, calls }))
      } catch (error) {
        console.log(JSON.stringify({
          loaded: false,
          code: error?.code,
          message: error?.message,
          calls,
        }))
      }
    `
    const result = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
      cwd: fileURLToPath(new URL('..', import.meta.url)),
      env: { ...process.env, DSH_INSTALL_DIR: installDir },
      encoding: 'utf8',
    })
    assert.equal(result.status, 0, result.stderr)
    const payload = JSON.parse(result.stdout.trim().split(/\r?\n/).pop())
    assert.equal(payload.loaded, false)
    assert.equal(payload.code, 'DSH_VERSION_UNSUPPORTED')
    assert.deepEqual(payload.calls, [])
    assert.match(payload.message, /0\.3\.0-rc\.5/)
    assert.match(payload.message, />=0\.4\.0-rc\.1 <0\.5\.0-0/)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})
