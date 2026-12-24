/**
 * Optional standalone Runtime Management console (HTTP API + static UI).
 *
 * It binds to loopback only and exposes the same safe snapshots as
 * AgentRuntimeManager. It never exposes prepareLaunch() or any secret value.
 * When a token is configured, every /api request must present it.
 */

import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { RuntimeManagementError } from './errors.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const DEFAULT_UI = path.resolve(HERE, '..', '..', 'ui', 'console.html')

function sendJson(res, status, value) {
  const body = JSON.stringify(value)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  })
  res.end(body)
}

function sendText(res, status, body, contentType) {
  res.writeHead(status, {
    'content-type': contentType,
    'content-length': Buffer.byteLength(body),
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    'content-security-policy': "default-src 'self'; script-src 'unsafe-inline'; style-src 'unsafe-inline'",
  })
  res.end(body)
}

function readJsonBody(req, limit = 64 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0
    const chunks = []
    req.on('data', (chunk) => {
      size += chunk.length
      if (size > limit) {
        reject(new RuntimeManagementError('RUNTIME_INVALID', 'request body too large'))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      if (chunks.length === 0) return resolve({})
      try {
        const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'))
        if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
          reject(new RuntimeManagementError('RUNTIME_INVALID', 'request body must be a JSON object'))
          return
        }
        resolve(parsed)
      } catch {
        reject(new RuntimeManagementError('RUNTIME_INVALID', 'request body is not valid JSON'))
      }
    })
    req.on('error', reject)
  })
}

function authorized(req, token) {
  if (token === undefined || token === null || token === '') return true
  const header = req.headers['x-management-token']
  const bearer = req.headers.authorization
  return header === token || bearer === `Bearer ${token}`
}

export function createManagementConsole(options) {
  const manager = options.manager
  if (manager === undefined) throw new TypeError('createManagementConsole requires a manager')
  const host = options.host ?? '127.0.0.1'
  const port = options.port ?? 0
  const token = options.token
  const uiPath = options.uiPath ?? DEFAULT_UI

  const server = http.createServer(async (req, res) => {
    try {
      const method = req.method ?? 'GET'
      const url = new URL(req.url ?? '/', `http://${host}`)
      const pathname = url.pathname
      if (method === 'GET' && (pathname === '/' || pathname === '/index.html')) {
        let html
        try {
          html = fs.readFileSync(uiPath, 'utf8')
        } catch {
          sendText(res, 500, 'Management UI asset is missing', 'text/plain; charset=utf-8')
          return
        }
        sendText(res, 200, html, 'text/html; charset=utf-8')
        return
      }
      if (!pathname.startsWith('/api/management/')) {
        sendJson(res, 404, { error: { code: 'NOT_FOUND', message: 'not found' } })
        return
      }
      if (!authorized(req, token)) {
        sendJson(res, 401, { error: { code: 'CONSOLE_UNAUTHORIZED', message: 'missing or invalid management token' } })
        return
      }
      const rest = pathname.slice('/api/management/'.length).split('/').filter(Boolean)
      if (method === 'GET' && rest.length === 1 && rest[0] === 'model') {
        sendJson(res, 200, await manager.getModelStatus())
        return
      }
      if (method === 'GET' && rest.length === 1 && rest[0] === 'runtimes') {
        const refresh = url.searchParams.get('refresh') === '1'
        if (refresh || manager.lastSnapshot === undefined) {
          sendJson(res, 200, await manager.detectAll())
        } else {
          sendJson(res, 200, manager.lastSnapshot)
        }
        return
      }
      if (method === 'POST' && rest.length === 1 && rest[0] === 'detect') {
        sendJson(res, 200, await manager.detectAll())
        return
      }
      if (rest[0] === 'runtimes' && rest.length >= 2) {
        const runtimeId = decodeURIComponent(rest[1])
        if (method === 'GET' && rest.length === 2) {
          const refresh = url.searchParams.get('refresh') !== '0'
          sendJson(res, 200, await manager.getRuntimeDetail(runtimeId, { refresh }))
          return
        }
        if (method === 'POST' && rest.length === 3 && rest[2] === 'probe') {
          sendJson(res, 200, await manager.detectRuntime(runtimeId))
          return
        }
        if (method === 'POST' && rest.length === 3 && rest[2] === 'enable') {
          const body = await readJsonBody(req)
          if (typeof body.enabled !== 'boolean') {
            sendJson(res, 400, { error: { code: 'RUNTIME_INVALID', message: 'enabled must be a boolean' } })
            return
          }
          manager.setEnabled(runtimeId, body.enabled)
          sendJson(res, 200, await manager.detectRuntime(runtimeId))
          return
        }
        if (method === 'PATCH' && rest.length === 3 && rest[2] === 'config') {
          const body = await readJsonBody(req)
          const updated = manager.updateRuntimeConfig(runtimeId, body)
          sendJson(res, 200, { id: updated.id, config: updated.config })
          return
        }
        if (method === 'POST' && rest.length === 3 && rest[2] === 'test-connection') {
          const body = await readJsonBody(req)
          sendJson(res, 200, await manager.testConnection(runtimeId, body))
          return
        }
        if (method === 'GET' && rest.length === 3 && rest[2] === 'logs') {
          sendJson(res, 200, { runtimeId, logs: manager.getLogs(runtimeId) })
          return
        }
      }
      sendJson(res, 404, { error: { code: 'NOT_FOUND', message: 'unknown management endpoint' } })
    } catch (error) {
      const status = error instanceof RuntimeManagementError
        ? (error.code === 'RUNTIME_UNKNOWN' ? 404 : error.code === 'CONSOLE_UNAUTHORIZED' ? 401 : 400)
        : 500
      sendJson(res, status, {
        error: {
          code: error?.code ?? 'INTERNAL_ERROR',
          message: error?.message ?? String(error),
          ...(error?.details === undefined ? {} : { details: error.details }),
        },
      })
    }
  })

  return new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(port, host, () => {
      const address = server.address()
      const actualPort = typeof address === 'object' && address !== null ? address.port : port
      resolve({
        server,
        host,
        port: actualPort,
        url: `http://${host}:${actualPort}/`,
        token,
        close: () => new Promise((done) => {
          server.close(() => done())
          server.closeAllConnections?.()
        }),
      })
    })
  })
}
