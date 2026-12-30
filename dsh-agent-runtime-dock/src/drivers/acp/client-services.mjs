/**
 * ACP v1 client-side filesystem and terminal services.
 *
 * These callbacks are real host side effects requested by the Agent. Every
 * read/write/command is routed through DSH ApprovalService; paths and commands
 * are never silently granted because the request came from an ACP method.
 * Terminal processes are owned by this session and are killed on dispose.
 */

import fs from 'node:fs/promises'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'

const DEFAULT_OUTPUT_BYTES = 1_048_576

function asApprovalError(error) {
  const wrapped = new Error('ACP client service denied: ' + String(error?.message ?? error))
  wrapped.code = 'ACP_CLIENT_SERVICE_DENIED'
  return wrapped
}

export class AcpClientServices {
  constructor(options = {}) {
    this.facade = options.facade
    this.approval = options.approval
    this.cwd = typeof options.cwd === 'string' && options.cwd.length > 0 ? options.cwd : process.cwd()
    this.terminals = new Map()
    this.disposed = false
    this.disposePromise = undefined
  }

  async _approve(toolName, reason, signal, callId) {
    if (this.disposed) throw asApprovalError('client services are disposed')
    if (this.approval === undefined || typeof this.approval.request !== 'function') {
      throw asApprovalError('DSH ApprovalService is unavailable')
    }
    let outcome
    try {
      outcome = await this.approval.request({
        agent: this.facade,
        toolName,
        ...(callId === undefined ? {} : { callId }),
        ...(reason === undefined ? {} : { reason: String(reason).slice(0, 1000) }),
        signal,
      })
    } catch (error) {
      throw asApprovalError(error)
    }
    if (outcome !== 'allowed-once') throw asApprovalError(outcome ?? 'approval denied')
  }

  _resolvePath(input) {
    if (typeof input !== 'string' || input.length === 0) throw new Error('path must be a non-empty string')
    return path.isAbsolute(input) ? path.resolve(input) : path.resolve(this.cwd, input)
  }

  async handle(method, params) {
    switch (method) {
      case 'fs/read_text_file':
        return this.readTextFile(params)
      case 'fs/write_text_file':
        return this.writeTextFile(params)
      case 'terminal/create':
        return this.createTerminal(params)
      case 'terminal/output':
        return this.terminalOutput(params)
      case 'terminal/wait_for_exit':
        return this.waitForTerminalExit(params)
      case 'terminal/kill':
        return this.killTerminal(params)
      case 'terminal/release':
        return this.releaseTerminal(params)
      default:
        throw new Error('unsupported ACP client method: ' + String(method))
    }
  }

  async readTextFile(params = {}) {
    const file = this._resolvePath(params.path)
    await this._approve('fs_read_text_file', 'ACP Agent requested read: ' + file, params.signal)
    const content = await fs.readFile(file, 'utf8')
    if (params.line === undefined && params.limit === undefined) return { content }
    const lines = content.split(/\r?\n/)
    const start = Math.max(0, (Number.isInteger(params.line) && params.line > 0 ? params.line : 1) - 1)
    const limit = Number.isInteger(params.limit) && params.limit > 0 ? params.limit : lines.length - start
    return { content: lines.slice(start, start + limit).join('\n') }
  }

  async writeTextFile(params = {}) {
    const file = this._resolvePath(params.path)
    if (typeof params.content !== 'string') throw new Error('write content must be a string')
    await this._approve('fs_write_text_file', 'ACP Agent requested write: ' + file, params.signal)
    await fs.mkdir(path.dirname(file), { recursive: true })
    await fs.writeFile(file, params.content, 'utf8')
    return {}
  }

  async createTerminal(params = {}) {
    if (typeof params.command !== 'string' || params.command.length === 0) throw new Error('terminal command is required')
    const args = Array.isArray(params.args) ? params.args.map(String) : []
    const cwd = typeof params.cwd === 'string' && params.cwd.length > 0 ? path.resolve(params.cwd) : this.cwd
    await this._approve('terminal_create', 'ACP Agent requested command: ' + [params.command, ...args].join(' '), params.signal)
    const env = { ...process.env }
    for (const item of Array.isArray(params.env) ? params.env : []) {
      if (item && typeof item.name === 'string') env[item.name] = String(item.value ?? '')
    }
    const limit = Number.isSafeInteger(params.outputByteLimit) && params.outputByteLimit > 0
      ? params.outputByteLimit
      : DEFAULT_OUTPUT_BYTES
    const child = spawn(params.command, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, shell: false })
    const exit = Promise.withResolvers()
    const record = {
      id: randomUUID(),
      child,
      output: '',
      truncated: false,
      limit,
      exitStatus: null,
      exit,
      exited: false,
      released: false,
    }
    const append = (chunk) => {
      record.output += String(chunk)
      if (Buffer.byteLength(record.output, 'utf8') > limit) {
        record.truncated = true
        let text = record.output
        while (Buffer.byteLength(text, 'utf8') > limit) text = text.slice(Math.ceil(text.length / 10))
        record.output = text
      }
    }
    child.stdout?.on('data', append)
    child.stderr?.on('data', append)
    child.on('error', (error) => {
      if (record.exited) return
      record.exited = true
      record.exitStatus = { exitCode: null, signal: null }
      append('\n[terminal error] ' + String(error?.message ?? error))
      record.exit.resolve(record.exitStatus)
    })
    child.on('exit', (code, signal) => {
      if (record.exited) return
      record.exited = true
      record.exitStatus = {
        exitCode: Number.isInteger(code) ? code : null,
        signal: typeof signal === 'string' ? signal : null,
      }
      record.exit.resolve(record.exitStatus)
    })
    this.terminals.set(record.id, record)
    return { terminalId: record.id }
  }

  _terminal(params) {
    const record = this.terminals.get(params?.terminalId)
    if (record === undefined) throw new Error('unknown terminalId: ' + String(params?.terminalId))
    return record
  }

  terminalOutput(params) {
    const record = this._terminal(params)
    return {
      output: record.output,
      truncated: record.truncated,
      exitStatus: record.exited ? record.exitStatus : null,
    }
  }

  async waitForTerminalExit(params) {
    const record = this._terminal(params)
    if (record.exited) return record.exitStatus
    return record.exit.promise
  }

  killTerminal(params) {
    const record = this._terminal(params)
    if (!record.exited) {
      try { record.child.kill() } catch { /* ignore */ }
    }
    return {}
  }

  async releaseTerminal(params) {
    const record = this.terminals.get(params?.terminalId)
    if (record === undefined) return {}
    if (!record.exited) {
      try { record.child.kill() } catch { /* ignore */ }
      await Promise.race([record.exit.promise, new Promise((resolve) => setTimeout(resolve, 1000))])
    }
    record.released = true
    this.terminals.delete(record.id)
    return {}
  }

  async dispose() {
    if (this.disposePromise !== undefined) return this.disposePromise
    this.disposePromise = (async () => {
      this.disposed = true
      for (const record of this.terminals.values()) {
        if (!record.exited) {
          try { record.child.kill() } catch { /* ignore */ }
        }
      }
      this.terminals.clear()
    })()
    return this.disposePromise
  }
}
