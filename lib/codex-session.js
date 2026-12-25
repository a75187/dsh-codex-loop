import { spawn } from 'node:child_process'
import { EventEmitter } from 'node:events'
import process from 'node:process'
import { errorText, truncate } from './util.js'

function killTree(pid) {
  if (!pid) return
  try {
    if (process.platform === 'win32') {
      const killer = spawn('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' })
      killer.on('error', () => { try { process.kill(pid) } catch {} })
    } else {
      try { process.kill(-pid, 'SIGKILL') } catch { try { process.kill(pid, 'SIGKILL') } catch {} }
    }
  } catch {
    // The process is already gone.
  }
}

/** JSONL JSON-RPC transport to a single `codex app-server` child. */
export class CodexRpc extends EventEmitter {
  constructor(executable, args, options = {}) {
    super()
    this.nextId = 1
    this.pending = new Map()
    this.closed = false
    this.stderrTail = []
    this.stdoutTail = []
    this.maxTail = options.maxTail || 30
    this.child = spawn(executable, args, {
      cwd: options.cwd,
      env: process.env,
      shell: false,
      windowsHide: true,
      detached: process.platform !== 'win32',
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    this.pid = this.child.pid
    this.exitPromise = new Promise(resolve => {
      let settled = false
      const finish = value => {
        if (settled) return
        settled = true
        resolve(value)
      }
      this.child.once('error', error => {
        this.emit('failure', new Error(`无法启动 Codex (${executable}): ${error.message}`))
        finish({ code: null, signal: null, error })
      })
      this.child.once('exit', (code, signal) => finish({ code, signal }))
    })
    let buffer = ''
    this.child.stdout.setEncoding('utf8')
    this.child.stdout.on('data', chunk => {
      buffer += chunk
      while (true) {
        const newline = buffer.indexOf('\n')
        if (newline < 0) break
        const line = buffer.slice(0, newline).replace(/\r$/, '')
        buffer = buffer.slice(newline + 1)
        if (!line.trim()) continue
        this.#line(line)
      }
      if (buffer.length > 100 * 1024 * 1024) {
        this.emit('failure', new Error('Codex protocol line exceeded 100 MiB buffer'))
        this.hardKill()
      }
    })
    this.child.stderr.setEncoding('utf8')
    this.child.stderr.on('data', chunk => {
      for (const line of chunk.split(/\r?\n/)) {
        if (line.trim()) this.stderrTail.push(truncate(line, 1000))
      }
      if (this.stderrTail.length > this.maxTail) this.stderrTail.splice(0, this.stderrTail.length - this.maxTail)
    })
    this.child.stdin.on('error', error => {
      if (!this.closed) this.emit('failure', new Error(`向 Codex 写入失败: ${error.message}`))
    })
    this.exitPromise.then(async outcome => {
      this.closed = true
      const error = outcome.error
        ? new Error(`无法启动 Codex: ${outcome.error.message}`)
        : new Error(`Codex app-server 已退出 (code=${outcome.code}, signal=${outcome.signal})${this.stderrTail.length ? `：${this.stderrTail.slice(-3).join(' | ')}` : ''}`)
      for (const { reject, timer } of this.pending.values()) {
        clearTimeout(timer)
        reject(error)
      }
      this.pending.clear()
      this.emit('exit', outcome, error)
    })
  }

  #line(line) {
    let message
    try {
      message = JSON.parse(line)
    } catch {
      this.stdoutTail.push(truncate(line, 1000))
      if (this.stdoutTail.length > this.maxTail) this.stdoutTail.shift()
      return
    }
    if (message && typeof message === 'object' && 'id' in message && typeof message.method === 'string') {
      // A server-initiated request. This plugin never grants interactive approvals.
      this.emit('serverRequest', message)
      return
    }
    if (message && typeof message === 'object' && 'id' in message && !('method' in message)) {
      const pending = this.pending.get(message.id)
      if (!pending) return
      this.pending.delete(message.id)
      clearTimeout(pending.timer)
      if (message.error) pending.reject(new Error(`${pending.method}: ${message.error.message || JSON.stringify(message.error)}`))
      else pending.resolve(message.result)
      return
    }
    if (message && typeof message === 'object' && typeof message.method === 'string') {
      this.emit('notification', message.method, message.params || {})
    }
  }

  request(method, params, timeoutMs = 30000) {
    if (this.closed) return Promise.reject(new Error('Codex 连接已关闭'))
    const id = this.nextId++
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new Error(`Codex 请求超时: ${method} (${timeoutMs}ms)`))
      }, timeoutMs)
      this.pending.set(id, { resolve, reject, method, timer })
      this.child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`)
    })
  }

  notify(method, params) {
    if (this.closed) return
    this.child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method, params })}\n`)
  }

  rejectServerRequest(message, reason) {
    if (this.closed) return
    this.child.stdin.write(`${JSON.stringify({
      jsonrpc: '2.0',
      id: message.id,
      error: { code: -32601, message: reason || 'Interactive Codex requests are disabled by dsh-codex-loop' },
    })}\n`)
  }

  async close(graceMs = 1200) {
    if (!this.closed) {
      this.closed = true
      try { this.child.stdin.end() } catch {}
      await Promise.race([this.exitPromise, new Promise(resolve => setTimeout(resolve, graceMs))])
      if (this.child.exitCode === null) {
        killTree(this.pid)
        await this.exitPromise
      }
    } else if (this.child.exitCode === null) {
      killTree(this.pid)
      await this.exitPromise
    }
  }

  hardKill() {
    this.closed = true
    killTree(this.pid)
  }
}

/**
 * One ephemeral Codex thread and exactly one user turn. Progress is derived from
 * app-server notifications, not from rendered stdout or a local web page.
 */
export class CodexSession extends EventEmitter {
  constructor(options, hooks) {
    super()
    this.options = options
    this.hooks = hooks
    this.rpc = new CodexRpc(options.executable, ['app-server', '--listen', 'stdio://'], { cwd: options.repo, maxTail: 30 })
    this.threadId = null
    this.turnId = null
    this.model = null
    this.effort = options.effort || null
    this.diff = ''
    this.finalMessage = ''
    this.turn = null
    this.terminalNotified = false
    this.itemStartedAt = new Map()
    this.rpc.on('serverRequest', message => {
      const method = message.method
      if (method.includes('Approval') || method.includes('approval')) {
        this.hooks.progress({ kind: 'interaction', event: method, note: '已拒绝交互式审批请求（本插件使用非交互 Codex）' })
        this.rpc.rejectServerRequest(message, 'Interactive approvals are disabled; the plugin requires non-interactive workspace-write execution')
      } else {
        this.rpc.rejectServerRequest(message, `Server request ${method} is not supported by dsh-codex-loop`)
      }
    })
    this.rpc.on('notification', (method, params) => this.#notification(method, params))
    this.rpc.on('failure', error => this.emit('failure', error))
    this.rpc.on('exit', (_outcome, error) => {
      if (!this.terminalNotified) this.emit('failure', error)
    })
  }

  async start(text) {
    await this.rpc.request('initialize', {
      clientInfo: { name: 'dsh-codex-loop', title: 'DSH Codex Loop', version: '0.1.0' },
      capabilities: { experimentalApi: false },
    }, 30000)
    this.rpc.notify('initialized', {})
    const threadParams = {
      cwd: this.options.repo,
      ephemeral: true,
      approvalPolicy: 'never',
      sandbox: this.options.sandbox ?? 'workspace-write',
    }
    if (this.options.model) threadParams.model = this.options.model
    const started = await this.rpc.request('thread/start', threadParams, 60000)
    this.threadId = started.thread?.id
    this.model = started.model || started.thread?.model || this.options.model || null
    if (!this.threadId) throw new Error('Codex thread/start 未返回 thread.id')
    this.emit('thread', { threadId: this.threadId, model: this.model, provider: started.modelProvider || null, cwd: started.cwd, approvalPolicy: started.approvalPolicy, sandbox: started.sandbox })
    const turnParams = {
      threadId: this.threadId,
      input: [{ type: 'text', text, text_elements: [] }],
    }
    if (this.options.model) turnParams.model = this.options.model
    if (this.options.effort) turnParams.effort = this.options.effort
    const turn = await this.rpc.request('turn/start', turnParams, 60000)
    this.turnId = turn.turn?.id || this.turnId
    if (turn.turn) this.turn = turn.turn
    this.emit('turn', { turnId: this.turnId, status: turn.turn?.status || 'inProgress' })
  }

  async interrupt() {
    if (!this.threadId || !this.turnId) throw new Error('Codex turn 尚未建立，无法发送 turn/interrupt')
    await this.rpc.request('turn/interrupt', { threadId: this.threadId, turnId: this.turnId }, 10000)
  }

  async close(graceMs = 1200) {
    await this.rpc.close(graceMs)
  }

  hardKill() {
    this.rpc.hardKill()
  }

  #notification(method, params) {
    if (params.threadId && this.threadId && params.threadId !== this.threadId) return
    switch (method) {
      case 'thread/started':
        this.hooks.progress({ kind: 'thread', threadId: params.thread?.id })
        break
      case 'thread/status/changed':
        this.hooks.progress({ kind: 'threadStatus', status: params.status })
        break
      case 'turn/started':
        this.turnId = params.turn?.id || this.turnId
        this.turn = params.turn || this.turn
        this.hooks.progress({ kind: 'turn', status: params.turn?.status || 'inProgress', turnId: this.turnId })
        break
      case 'turn/plan/updated':
        this.hooks.progress({ kind: 'plan', explanation: params.explanation ?? null, plan: Array.isArray(params.plan) ? params.plan : [] })
        break
      case 'turn/diff/updated':
        if (typeof params.diff === 'string') {
          this.diff = params.diff
          this.hooks.progress({ kind: 'diff', chars: params.diff.length })
        }
        break
      case 'thread/tokenUsage/updated':
        this.hooks.progress({ kind: 'tokenUsage', tokenUsage: params.tokenUsage })
        break
      case 'item/started':
        if (params.item?.id) this.itemStartedAt.set(params.item.id, params.startedAtMs || Date.now())
        this.#item('started', params.item)
        break
      case 'item/completed':
        this.#item('completed', params.item)
        break
      case 'item/agentMessage/delta':
        // Deltas can be token-sized; accumulation is only for live display.
        this.hooks.delta(typeof params.delta === 'string' ? params.delta : '')
        break
      case 'warning':
      case 'error':
        this.hooks.progress({ kind: method === 'warning' ? 'warning' : 'error', message: params.message || params.error?.message || JSON.stringify(params) })
        break
      case 'turn/completed': {
        if (this.terminalNotified) break
        this.terminalNotified = true
        this.turn = params.turn || this.turn
        this.turnId = params.turn?.id || this.turnId
        for (const item of this.turn?.items || []) {
          if (item.type === 'agentMessage' && typeof item.text === 'string' && item.text.trim()) this.finalMessage = item.text.trim()
        }
        this.emit('terminal', {
          status: this.turn?.status || 'failed',
          turnId: this.turnId,
          error: this.turn?.error || null,
          startedAt: this.turn?.startedAt || null,
          completedAt: this.turn?.completedAt || null,
          durationMs: this.turn?.durationMs || null,
          items: Array.isArray(this.turn?.items) ? this.turn.items : [],
        })
        break
      }
      default:
        // Unknown or high-volume notifications are intentionally ignored rather
        // than guessed at. Known state is still updated through the above events.
        break
    }
  }

  #item(lifecycle, item) {
    if (!item || typeof item !== 'object') return
    if (lifecycle === 'completed' && item.type === 'agentMessage' && typeof item.text === 'string' && item.text.trim()) {
      this.finalMessage = item.text.trim()
    }
    if (item.type === 'agentMessage' && lifecycle === 'completed' && this.finalMessage) {
      // The final item and notification order can vary slightly. Keep the latest
      // completed assistant text; a turn/completed payload remains authoritative.
    }
    this.hooks.progress({ kind: 'item', lifecycle, item: summarizeItem(item) })
  }
}

export function summarizeItem(item) {
  const base = { id: item.id, type: item.type, status: item.status || null }
  switch (item.type) {
    case 'agentMessage':
      return { ...base, text: truncate(item.text || '', 8000), phase: item.phase || null }
    case 'reasoning':
      return { ...base, summary: Array.isArray(item.summary) ? item.summary.map(x => truncate(String(x), 1000)).slice(-5) : [] }
    case 'plan':
      return { ...base, text: truncate(item.text || '', 6000) }
    case 'commandExecution':
      return { ...base, command: truncate(item.command || '', 1000), cwd: item.cwd || null, exitCode: item.exitCode ?? null, durationMs: item.durationMs ?? null, output: truncate(item.aggregatedOutput || '', 4000) }
    case 'fileChange':
      return { ...base, changes: Array.isArray(item.changes) ? item.changes.slice(0, 100).map(change => ({ path: change.path, kind: change.kind, diff: truncate(change.diff || '', 1000) })) : [] }
    case 'mcpToolCall':
    case 'dynamicToolCall':
      return { ...base, tool: item.tool || item.name || null, server: item.server || null, arguments: truncate(JSON.stringify(item.arguments ?? {}), 1000), result: truncate(JSON.stringify(item.result ?? item.content ?? ''), 2000) }
    case 'webSearch':
      return { ...base, query: item.query || '' }
    case 'error':
      return { ...base, message: item.message || '' }
    default:
      return { ...base, detail: truncate(JSON.stringify(item), 1500) }
  }
}
