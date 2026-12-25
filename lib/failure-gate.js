import { promises as fs } from 'node:fs'
import path from 'node:path'
import { atomicJson, now, truncate } from './util.js'

export const DEFAULT_AUTHORIZATION_MARKER = '[codex-direct-allow]'

// A run that ends without a usable DSH review must never wake the paid main
// model on its own. Cancellation is deliberately excluded: a user-directed
// cancel does not mean Codex/review failed.
export const FAILURE_OUTCOMES = Object.freeze(new Set([
  'codexFailed',
  'failed',
  'codexInterrupted',
  'timedOut',
  'lost',
  'reviewFailed',
  'reviewTimedOut',
  'reviewMalformed',
  'reviewInvalidated',
]))

// During a failure lock the main agent may still inspect state and explain the
// failure. Every other tool is denied by default, including future tools that
// were not known when this plugin was written.
const READ_ONLY_TOOLS = new Set([
  'read',
  'read_image',
  'grep',
  'glob',
  'codex_status',
  'web_search',
  'web_fetch',
  'search_context',
  'acp_status',
  'acp_cache',
  'list_agents',
  'get_goal',
])

export function isFailureOutcome(status) {
  return FAILURE_OUTCOMES.has(status)
}

export function messageText(message) {
  if (!Array.isArray(message?.content)) return ''
  return message.content
    .filter(block => block?.type === 'text' && typeof block.text === 'string')
    .map(block => block.text)
    .join('\n')
}

// Real DSH user input carries an RPC id. Codex-loop's own follow-up messages
// have source.kind === 'user' but no rpcId, so they can never release a gate.
export function isGenuineUserMessage(message) {
  if (message?.role !== 'user') return false
  const source = message.source
  return source?.kind === 'user'
    && typeof source.rpcId === 'string'
    && source.rpcId.trim().length > 0
}

export function authorizesDirectImplementation(message, marker = DEFAULT_AUTHORIZATION_MARKER) {
  return isGenuineUserMessage(message) && messageText(message).includes(marker)
}

/**
 * Per-origin-session write lock after a failed Codex run or failed review.
 * The lock is in-memory for synchronous tool guards and persisted so a plugin
 * reload cannot silently release it. Only a genuine DSH user message carrying
 * the explicit authorization marker releases it.
 */
export class FailureGates {
  constructor({ stateDir = '', authorizationMarker = DEFAULT_AUTHORIZATION_MARKER } = {}) {
    this.stateDir = stateDir
    this.authorizationMarker = String(authorizationMarker || '').trim() || DEFAULT_AUTHORIZATION_MARKER
    this.gates = new Map()
    this.lastError = null
    this._saveChain = Promise.resolve()
    this.ready = this.#load()
  }

  #file() {
    return path.join(this.stateDir, 'failure-gates.json')
  }

  async #load() {
    if (!this.stateDir) return
    try {
      await fs.mkdir(this.stateDir, { recursive: true })
      const parsed = JSON.parse(await fs.readFile(this.#file(), 'utf8'))
      if (!Array.isArray(parsed?.gates)) return
      for (const gate of parsed.gates) {
        if (typeof gate?.sessionId !== 'string' || !gate.sessionId) continue
        if (!isFailureOutcome(gate.status)) continue
        this.gates.set(gate.sessionId, {
          sessionId: gate.sessionId,
          runId: String(gate.runId || ''),
          status: gate.status,
          reason: String(gate.reason || ''),
          at: String(gate.at || now()),
        })
      }
    } catch (error) {
      // Missing state is the normal first-run case. A corrupt file is ignored
      // rather than blocking the whole plugin from loading.
      if (error?.code !== 'ENOENT') this.lastError = truncate(String(error), 500)
    }
  }

  #save() {
    if (!this.stateDir) return Promise.resolve()
    const snapshot = {
      version: 1,
      gates: [...this.gates.values()],
    }
    this._saveChain = this._saveChain.catch(() => {}).then(async () => {
      try {
        await atomicJson(this.#file(), snapshot)
        this.lastError = null
      } catch (error) {
        this.lastError = truncate(String(error), 500)
      }
    })
    return this._saveChain
  }

  arm({ sessionId, runId = '', status, reason = '' }) {
    if (!sessionId || !isFailureOutcome(status)) return false
    this.gates.set(sessionId, {
      sessionId: String(sessionId),
      runId: String(runId),
      status,
      reason: truncate(String(reason || ''), 800),
      at: now(),
    })
    void this.#save()
    return true
  }

  onInboxInserted(agent, message) {
    const gate = this.gates.get(agent?.id)
    if (!gate || !authorizesDirectImplementation(message, this.authorizationMarker)) return false
    this.gates.delete(agent.id)
    void this.#save()
    return true
  }

  #sessionId(agentOrId) {
    if (typeof agentOrId === 'string') return agentOrId
    return agentOrId?.id
  }

  get(agentOrId) {
    const gate = this.gates.get(this.#sessionId(agentOrId))
    return gate ? { ...gate } : null
  }

  status(agentOrId) {
    const gate = this.get(agentOrId)
    return {
      active: Boolean(gate),
      gate,
      authorizationMarker: this.authorizationMarker,
    }
  }

  checkTool(agent, toolName) {
    const gate = this.get(agent)
    if (!gate || READ_ONLY_TOOLS.has(toolName)) return undefined
    const runLabel = gate.runId ? ` runId=${gate.runId}` : ''
    const why = `最近一次 Codex/复核异常（status=${gate.status}${runLabel}）。`
    return {
      reason: [
        '[dsh-codex-loop 失败安全闸]',
        why,
        `当前会话已锁定，禁止调用有副作用的工具“${toolName}”，包括写文件、执行命令、启动其他代理或再次调用 codex_start/codex_cancel。`,
        '请立即向用户说明失败阶段与原因并停下，不得自行接手实现；只读查询（如 codex_status）仍可用。',
        `只有用户本人在当前会话发送新的真实消息，且消息包含明确的授权标记 ${this.authorizationMarker}，才会解除锁定。`,
      ].join(' '),
      info: {
        name: 'dsh-codex-loop',
        code: 'CODEX_FAILURE_GATE',
        reason: why,
      },
    }
  }
}
