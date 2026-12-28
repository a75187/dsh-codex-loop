import { randomUUID } from 'node:crypto'
import { existsSync, promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import process from 'node:process'
import { Config } from './config.js'
import { CodexSession } from './codex-session.js'
import { FailureGates, isFailureOutcome } from './failure-gate.js'
import { diffFingerprints, fingerprint, fingerprintSummary } from './fingerprint.js'
import { makeReviewTools } from './review-tools.js'
import {
  assistantText, atomicJson, errorText, groupBySeverity, negotiationPrompt, newId, now, plainConfig,
  parseNegotiation, parseVerdict, publicSnapshot, reviewFollowUp, reviewOutcome,
  selectNegotiationFindings, sleep, truncate,
} from './util.js'

export { Config }
export const name = 'dsh-codex-loop'
export const inject = ['agents', 'tools']

const ACTIVE = new Set(['starting', 'running', 'reviewing'])
const REVIEW_TOOL_NAMES = ['codex_review_list', 'codex_review_read', 'codex_review_search', 'codex_review_test']
const FINAL_LABELS = {
  passed: '复核通过',
  changesSuggested: '需要修改（未自动返工）',
  negotiated: '已协商（待返工）',
  reviewUncertain: '无法确定（未自动返工）',
  reviewMalformed: '复核格式错误（未采信为通过）',
  reviewTimedOut: '复核超时',
  reviewFailed: '复核失败',
  reviewInvalidated: '复核期间出现非预期文件变更，结论作废',
  codexFailed: 'Codex 失败',
  codexInterrupted: 'Codex 被中断',
  failed: '运行失败',
  cancelled: '已取消',
  timedOut: '执行超时',
  lost: 'DSH/插件重启，已失联（不续跑）',
}

const textOutput = {
  schema: {
    type: 'object',
    properties: { content: { type: 'string' } },
    required: ['content'],
    additionalProperties: false,
  },
  render(_args, value) {
    return [{ type: 'text', text: value.content }]
  },
}

function params(properties, required = []) {
  return { type: 'object', properties, required, additionalProperties: false }
}

function autoExecutable(configured) {
  if (configured.trim()) return configured.trim()
  if (process.env.CODEX_BIN?.trim()) return process.env.CODEX_BIN.trim()
  if (process.platform === 'win32') {
    const appData = process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming')
    const npm = path.join(appData, 'npm', 'node_modules', '@openai', 'codex', 'node_modules', '@openai', 'codex-win32-x64', 'vendor', 'x86_64-pc-windows-msvc', 'bin', 'codex.exe')
    if (existsSync(npm)) return npm
  }
  return 'codex'
}

function optionBag(provider, model, effort) {
  const options = {}
  if (provider) options.provider = provider
  if (model) options.model = model
  if (effort) options.reasoningEffort = effort
  return options
}

function reviewPrompt(run, config) {
  const files = run.changes.files || []
  const changeText = files.length
    ? files.map(file => `- ${file.kind}: ${file.path}${typeof file.size === 'number' ? ` (${file.size} bytes)` : ''}`).join('\n')
    : '（指纹未发现源码文件变化；仍须核对任务是否确实完成）'
  const patch = run._diff?.trim()
    ? truncate(run._diff.trim(), config.review.maxDiffChars)
    : '（Codex app-server 未提供 turn diff；请用 codex_review_read 读取上面列出的变更文件及相关调用点）'
  const limits = []
  if (run.changes.fingerprint?.overflow) limits.push('Codex 完成后的工作区指纹超过文件数上限，变更清单可能不完整。')
  if (run.changes.fingerprint?.excludedCount) limits.push(`Excluded paths: ${run.changes.fingerprint.excludedCount}; the change list may be incomplete.`)
  const testsEnabled = (config.review.testCommands || []).length > 0
  return [
    '你是 dsh-codex-loop 启动的独立 DSH GPT 复核 Agent。Codex 是本轮编码执行者；你没有执行编码的职责。只复核它刚完成的候选改动，不修改源码、不提交、不推送、不启动下一轮 Codex。',
    '',
    `runId: ${run.id}`,
    `仓库: ${run.repo}`,
    `原始任务（Codex 收到的完整任务书）:\n<task>\n${run.task}\n</task>`,
    '',
    `Codex 的最终回复（只是被审查的声明，不是事实验证）:\n<codex_final>\n${truncate(run._finalMessage || '（无最终文本）', 16000)}\n</codex_final>`,
    '',
    `Codex 自基线以来的源码候选变更（生成目录、构建产物和 .git 不在指纹内）:\n${changeText}`,
    '',
    `Codex turn diff:\n<diff>\n${patch}\n</diff>`,
    '',
    '你可以使用且只能使用以下只读复核工具；所有路径均相对上面仓库：',
    '- codex_review_list({runId,path?,maxDepth?,limit?})：列出源码路径。',
    '- codex_review_read({runId,path,offset?,limit?})：读取源码。',
    '- codex_review_search({runId,pattern,path?,extensions?,caseSensitive?,maxResults?})：正则搜索调用点和实现。',
    testsEnabled
      ? '- codex_review_test({runId,name?})：仅运行插件配置明确允许的测试；它会报告真实退出码和截断输出。'
      : '- 当前没有配置允许运行的测试，不要假装运行了测试；在 limitations 中说明仅静态复核。',
    '测试只允许在配置的构建目录产生副作用；若测试改动了源码或任何非预期文件，插件会作废整个复核。不要试图写入、修改、删除文件，也不要调用其他工具。',
    '',
    '复核要求：',
    '1. 以 task 为验收标准，检查候选 diff 和必要的相关文件/调用链；不能只信 Codex 的最终回复。',
    '2. 每条 finding 应落到具体文件、行、行为和证据，并给出 severity：',
    '   - p0（阻断）：功能无法工作、数据损坏或丢失、安全漏洞、崩溃、构建或测试失败。',
    '   - p1（重要）：偏离需求、明显 bug、遗漏验收项，或影响正确性、健壮性。',
    '   - p2（建议）：代码风格、命名、可读性、非阻断的性能优化等。',
    '   每条 finding 都要给出布尔值 severityUncertain（默认 false）；严重度拿不准时设为 true，并在 severity 中给出最可能的分级，交给主代理向用户确认。',
    '3. verdict=pass 表示没有需要修改的重要问题，可以有 p2 建议；needs_changes 表示发现需要修改的 p0/p1 问题；整体结论证据不足、无法访问或没有跑关键验证时用 uncertain，不要猜测通过。',
    '4. 这不是要求代码全仓库完美。范围限于本次任务和本次改动引入的回归。',
    '5. 你的结论是交给 Codex 独立判断的参考意见，不是整改命令。每条 finding 的 issue 用客观中性的口吻陈述「观察到的行为 + 证据 + 与任务的差异」，不要写成命令或整改处方，避免「必须 / 应当 / 需要 / 建议」这类要求如何修改的措辞；问题是否属实、如何修复，留给 Codex 自行判断。summary 同样保持中性陈述，不下达整改要求。',
    '6. 最终回复必须给出一个 JSON 代码块，且键符合下列结构；summary 用中文。',
    '```json',
    '{"verdict":"pass|needs_changes|uncertain","summary":"结论摘要","findings":[{"severity":"p0|p1|p2","severityUncertain":false,"path":"相对路径","line":123,"issue":"问题与证据"}],"tests":[{"name":"已运行或建议的测试名","result":"pass|fail|not_run","detail":"实际结果或未运行原因"}],"limitations":["未覆盖范围或不确定项"]}',
    '```',
    '',
    ...(limits.length ? [`指纹限制（需要写入 limitations）：${limits.join(' ')}`] : []),
    '插件只自动复核一次；needs_changes 下的 p0/p1 可作为参考交给 Codex 只读协商，不会自动返工。',
  ].join('\n')
}

class CodexLoopService {
  constructor(ctx, config) {
    this.ctx = ctx
    this.config = config
    this.runs = new Map()
    this.shuttingDown = false
    this.executable = autoExecutable(config.codexExecutable || '')
    this.stateDir = path.resolve((config.stateDir || '').trim() || path.join(os.homedir(), '.dsh', 'codex-loop', 'state'))
    this.failureGates = new FailureGates({
      stateDir: this.stateDir,
      authorizationMarker: config.failureGate?.authorizationMarker,
    })
    this.ready = this.#load()
    // Serialize only admission and replacement work. status/cancel remain independent.
    this._startQueue = Promise.resolve()
  }

  async #load() {
    await fs.mkdir(this.stateDir, { recursive: true })
    await this.failureGates.ready
    let names = []
    try {
      names = (await fs.readdir(this.stateDir)).filter(name => /^codex-[0-9a-f-]+\.json$/i.test(name))
    } catch {
      return
    }
    names.sort()
    for (const name of names) {
      try {
        const saved = JSON.parse(await fs.readFile(path.join(this.stateDir, name), 'utf8'))
        if (!saved?.runId || this.runs.has(saved.runId)) continue
        const wasActive = ACTIVE.has(saved.status)
        const savedRound = Number.isInteger(saved.round) && saved.round >= 0 ? saved.round : 0
        const savedMaxRounds = Number.isInteger(saved.maxRounds) && saved.maxRounds >= 1
          ? saved.maxRounds
          : (Number.isInteger(saved.result?.maxRounds) && saved.result.maxRounds >= 1
              ? saved.result.maxRounds : this.config.review.maxRounds)
        const savedReworkOf = typeof saved.reworkOf === 'string' && saved.reworkOf.trim() ? saved.reworkOf : null
        const run = {
          ...saved,
          id: saved.runId,
          rootRunId: typeof saved.rootRunId === 'string' && saved.rootRunId ? saved.rootRunId : saved.runId,
          reworkOf: savedReworkOf,
          round: savedRound,
          maxRounds: savedMaxRounds,
          status: wasActive ? 'lost' : saved.status,
          phase: wasActive ? 'lost' : saved.phase,
          updatedAt: wasActive ? now() : saved.updatedAt,
          error: wasActive ? { code: 'DSH_RESTARTED', message: '插件启动时发现上次运行未终结；只保留状态，不自动恢复进程、会话或复核。' } : saved.error,
          finalized: true,
          _persistedOnly: true,
          _done: Promise.resolve(),
        }
        const previousResult = wasActive ? {
          outcome: 'lost',
          label: FINAL_LABELS.lost,
          message: 'DSH 或插件在运行中退出/重载；不续跑、不复用旧 PID 或 GPT 复核会话。',
          codexCompleted: Boolean(saved.codexCompleted),
          verdict: saved.review?.verdict || null,
        } : saved.result
        run.result = {
          ...(previousResult && typeof previousResult === 'object' && !Array.isArray(previousResult) ? previousResult : {}),
          rootRunId: run.rootRunId,
          reworkOf: run.reworkOf,
          round: run.round,
          maxRounds: run.maxRounds,
          finalRound: run.round >= run.maxRounds,
        }
        this.runs.set(run.id, run)
        if (wasActive) {
          await atomicJson(path.join(this.stateDir, `${run.id}.json`), this.#persisted(run))
          this.failureGates.arm({
            sessionId: run.originSessionId,
            runId: run.id,
            status: 'lost',
            reason: 'DSH 或插件在运行中退出/重载；状态不再自动续跑。',
          })
        }
      } catch {
        // A corrupt individual record is ignored; it never blocks plugin startup.
      }
    }
  }

  #persisted(run) {
    return {
      version: 2,
      ...publicSnapshot(run),
      // Internal metadata for restoring the failure gate after a reload. Public
      // snapshots are rebuilt by publicSnapshot(), so this is not echoed to tools.
      originSessionId: run._originAgent?.id || run.originSessionId || null,
      codexCompleted: run.codexCompleted || false,
    }
  }

  #saveNow(run) {
    const snapshot = this.#persisted(run)
    const previous = run._saveChain || Promise.resolve()
    run._saveChain = previous.catch(() => {}).then(() => atomicJson(path.join(this.stateDir, `${run.id}.json`), snapshot)).catch(error => {
      run._persistError = { at: now(), message: errorText(error) }
    })
    return run._saveChain
  }

  #touch(run) {
    run.updatedAt = now()
    if (run._saveTimer) return
    run._saveTimer = setTimeout(() => {
      run._saveTimer = null
      void this.#saveNow(run)
    }, 300)
    run._saveTimer.unref?.()
  }

  #timer(run, fn, ms) {
    const handle = setTimeout(() => {
      run._timers.delete(handle)
      fn()
    }, Math.max(1, ms))
    handle.unref?.()
    run._timers.add(handle)
    return handle
  }

  #clearTimer(run, handle) {
    if (handle) {
      clearTimeout(handle)
      run._timers.delete(handle)
    }
  }

  #clearAllTimers(run) {
    for (const handle of run._timers) clearTimeout(handle)
    run._timers.clear()
    if (run._saveTimer) clearTimeout(run._saveTimer)
    run._saveTimer = null
  }

  #makeRun({ repo, task, title, model, effort, origin, round, rootRunId, reworkOf, maxRounds }) {
    const initialReview = {
      status: 'notStarted',
      startedAt: null,
      completedAt: null,
      configured: { provider: this.config.review.provider, model: this.config.review.model, reasoningEffort: this.config.review.reasoningEffort },
      verdict: null,
      summary: null,
      findings: [],
      tests: [],
      limitations: [],
    }
    const id = newId('codex')
    return {
      id,
      title,
      repo,
      task,
      rootRunId: rootRunId || id,
      reworkOf: reworkOf || null,
      round,
      maxRounds: maxRounds ?? this.config.review.maxRounds,
      status: 'starting',
      phase: 'codex',
      createdAt: now(),
      updatedAt: now(),
      originSessionId: origin?.id || null,
      _originAgent: origin || null,
      codex: {
        executable: this.executable,
        requestedModel: model || null,
        requestedEffort: effort || null,
        threadId: null,
        turnId: null,
        model: null,
        provider: null,
        terminal: null,
      },
      progress: {
        eventCount: 0,
        lastEventAt: null,
        lastActivity: '已创建运行，准备采集基线',
        threadStatus: null,
        plan: [],
        assistant: '',
        streamingTail: '',
        recentItems: [],
        tokenUsage: null,
        warnings: [],
      },
      changes: { status: 'notCaptured', count: 0, files: [], fingerprint: null, limitations: [] },
      review: initialReview,
      result: null,
      error: null,
      notification: { status: 'pending', at: null },
      codexCompleted: false,
      finalized: false,
      _doneResolve: null,
      _timers: new Set(),
      _baseline: null,
      _reviewBaseline: null,
      _diff: '',
      _finalMessage: '',
      _stopRequested: null,
      _session: null,
      _reviewScope: null,
      _cancelNegotiation: null,
    }
  }

  #active() {
    return [...this.runs.values()].filter(run => ACTIVE.has(run.status) && !run.finalized)
  }

  sameRepo(a, b) {
    if (process.platform === 'win32') return a.toLowerCase() === b.toLowerCase()
    return a === b
  }

  #progress(run, payload) {
    if (run.finalized) return
    const progress = run.progress
    progress.eventCount++
    progress.lastEventAt = now()
    const kind = payload.kind
    if (kind === 'plan') {
      progress.plan = Array.isArray(payload.plan) ? payload.plan : []
      progress.lastActivity = 'Codex 更新了计划。'
    } else if (kind === 'item') {
      const item = payload.item
      const index = progress.recentItems.findIndex(existing => existing.id === item.id)
      if (index >= 0) progress.recentItems[index] = { ...progress.recentItems[index], ...item, lifecycle: payload.lifecycle }
      else progress.recentItems.push({ ...item, lifecycle: payload.lifecycle })
      if (progress.recentItems.length > 30) progress.recentItems.splice(0, progress.recentItems.length - 30)
      if (item.type === 'agentMessage' && typeof item.text === 'string') {
        progress.assistant = truncate(item.text, this.config.progress.maxMessageChars)
        if (payload.lifecycle === 'completed') progress.streamingTail = ''
        progress.lastActivity = 'Codex 输出了文字。'
      } else if (item.type === 'commandExecution') progress.lastActivity = `命令 ${item.status || payload.lifecycle}: ${truncate(item.command || '', 160)}`
      else if (item.type === 'fileChange') progress.lastActivity = `文件变更 ${item.status || payload.lifecycle}`
      else if (item.type === 'reasoning') progress.lastActivity = 'Codex 正在推理'
      else progress.lastActivity = `${item.type} ${payload.lifecycle}`
    } else if (kind === 'tokenUsage') {
      progress.tokenUsage = payload.tokenUsage
      progress.lastActivity = 'Codex 报告了 token 用量'
    } else if (kind === 'threadStatus') {
      progress.threadStatus = payload.status
      progress.lastActivity = `线程状态 ${payload.status?.type || 'unknown'}`
    } else if (kind === 'turn') {
      run.codex.turnId = payload.turnId || run.codex.turnId
      progress.lastActivity = `turn ${payload.status}`
    } else if (kind === 'diff') {
      progress.lastActivity = `Codex diff updated: ${payload.chars} chars`
    } else if (kind === 'thread') {
      run.codex.threadId = payload.threadId || run.codex.threadId
      progress.lastActivity = 'Codex 已创建临时线程。'
    } else if (kind === 'warning' || kind === 'error') {
      progress.warnings.push({ at: now(), kind, message: truncate(String(payload.message || ''), 2000) })
      if (progress.warnings.length > 12) progress.warnings.shift()
      progress.lastActivity = `${kind}: ${truncate(String(payload.message || ''), 200)}`
    } else {
      progress.lastActivity = kind
    }
    this.#touch(run)
  }

  async start(input, origin) {
    const previous = this._startQueue
    let release
    this._startQueue = new Promise(resolve => { release = resolve })
    await previous.catch(() => {})
    try {
      return await this.#startSerialized(input, origin)
    } finally {
      release()
    }
  }

  async #startSerialized(input, origin) {
    await this.ready
    if (this.shuttingDown) throw new Error('dsh-codex-loop 正在卸载，不能启动新的 Codex 任务')
    const rawRepo = String(input?.repo || '').trim()
    const task = String(input?.task || '').trim()
    if (!rawRepo || !task) throw new Error('repo 和 task 必填')
    if (task.length > this.config.execution.maxTaskChars) throw new Error(`任务书 ${task.length} 字符，超过 execution.maxTaskChars=${this.config.execution.maxTaskChars}`)
    const candidateRepo = path.resolve(rawRepo)
    const stat = await fs.stat(candidateRepo)
    if (!stat.isDirectory()) throw new Error(`repo 不是目录: ${candidateRepo}`)
    const repo = await fs.realpath(candidateRepo)
    const title = truncate(String(input?.title || task.split(/\r?\n/)[0]).trim() || 'Codex 编码任务', 120)
    const configuredModel = String(this.config.execution.model || '').trim()
    const model = input?.model ? String(input.model).trim() : configuredModel
    const effort = input?.effort ? String(input.effort).trim() : ''
    const hasReworkOf = input?.reworkOf !== undefined
    if (hasReworkOf && typeof input.reworkOf !== 'string') throw new Error('reworkOf must be a string')
    const reworkOf = hasReworkOf ? input.reworkOf.trim() : ''
    if (hasReworkOf && !reworkOf) throw new Error('reworkOf must not be empty')
    const newTask = input?.newTask === true
    const replace = input?.replace === true
    if (reworkOf && newTask) throw new Error('reworkOf and newTask are mutually exclusive')

    const hasRound = input && Object.prototype.hasOwnProperty.call(input, 'round') && input.round !== undefined

    let round = 0
    let rootRunId = null
    let maxRounds = this.config.review.maxRounds
    if (reworkOf) {
      const parent = this.runs.get(reworkOf)
      if (!parent) throw new Error(`reworkOf parent does not exist: ${reworkOf}`)
      if (ACTIVE.has(parent.status) || !parent.finalized) throw new Error(`reworkOf parent is still active: ${reworkOf}`)
      if (!this.sameRepo(parent.repo, repo)) throw new Error(`reworkOf parent belongs to another repository: ${reworkOf}`)
      const child = [...this.runs.values()].find(run => run.reworkOf === parent.id)
      if (child) {
        throw new Error(`reworkOf parent ${parent.id} already has a direct child ${child.id}; use the latest leaf run as reworkOf`)
      }
      if (parent.round >= parent.maxRounds) {
        throw new Error(`reworkOf parent already reached maxRounds=${parent.maxRounds}`)
      }
      round = parent.round + 1
      rootRunId = parent.rootRunId || parent.id
      maxRounds = parent.maxRounds
      if (hasRound && (!Number.isInteger(input.round) || input.round < 0)) {
        throw new Error('round is a non-negative integer migration assertion')
      }
      if (hasRound && input.round !== round) {
        throw new Error(`round must match the plugin-computed value ${round}; pass reworkOf instead`)
      }
    } else {
      const sameRepoActive = this.#active().filter(run => this.sameRepo(run.repo, repo))
      // This check deliberately precedes the history/newTask gate.
      if (sameRepoActive.length && !replace) {
        const activeIds = sameRepoActive.map(run => `${run.id} (${run.status})`).join(', ')
        throw new Error(`same-repository active task conflict: ${activeIds}; confirm replacement with replace: true${newTask ? '' : ' and newTask: true'}`)
      }
      if (sameRepoActive.length && replace && !newTask) {
        throw new Error('replacing a same-repository active task for a new root requires newTask: true')
      }
      const hasHistory = [...this.runs.values()].some(run => this.sameRepo(run.repo, repo))
      if (hasHistory && !newTask) {
        throw new Error('same-repository history exists; pass reworkOf: "<runId>" for rework or newTask: true for a new root')
      }
      if (hasRound && (!Number.isInteger(input.round) || input.round < 0)) {
        throw new Error('round is a non-negative integer migration assertion')
      }
      if (hasRound && input.round > 0) {
        throw new Error('round > 0 requires reworkOf; pass reworkOf instead')
      }
      rootRunId = null
      round = 0
    }

    const sameRepoActive = this.#active().filter(run => this.sameRepo(run.repo, repo))
    if (sameRepoActive.length && !replace) {
      throw new Error('same-repository active task conflict')
    }
    const projectedActive = this.#active().length - sameRepoActive.length + 1
    if (projectedActive > this.config.maxConcurrentRuns) {
      throw new Error(`maxConcurrentRuns=${this.config.maxConcurrentRuns} would be exceeded after replacement`)
    }

    // All validation and capacity checks are complete before touching an old run.
    for (const old of sameRepoActive) await this.requestStop(old, 'replaced')
    for (const old of sameRepoActive) {
      await Promise.race([old._done, sleep(this.config.execution.interruptGraceMs + 2000)])
      if (!old.finalized) this.#forceStop(old, 'replaced')
    }
    const run = this.#makeRun({ repo, task, title, model, effort, origin, round, rootRunId, reworkOf: reworkOf || null, maxRounds })
    run._done = new Promise(resolve => { run._doneResolve = resolve })
    this.runs.set(run.id, run)
    await this.#saveNow(run)
    void this.#launch(run).catch(error => {
      if (!run.finalized) this.#finalize(run, run.phase === 'review' ? 'reviewFailed' : 'failed', { error: errorText(error) })
    })
    return publicSnapshot(run)
  }

  async #launch(run) {
    this.#progress(run, { kind: 'baseline', detail: 'capturing pre-Codex workspace fingerprint' })
    const baseline = await fingerprint(run.repo, {
      allowedSideEffectPaths: this.config.review.allowedSideEffectPaths,
      maxFiles: this.config.review.maxFingerprintFiles,
      maxHashFileBytes: this.config.review.maxHashFileBytes,
    })
    run._baseline = baseline
    this.#progress(run, { kind: 'baseline', detail: `captured ${baseline.files.size} files` })
    if (run.finalized || run._stopRequested) return
    const session = new CodexSession({
      executable: this.executable,
      repo: run.repo,
      model: run.codex.requestedModel,
      effort: run.codex.requestedEffort,
    }, {
      progress: payload => this.#progress(run, payload),
      delta: delta => {
        if (run.finalized) return
        run.progress.streamingTail = truncate(`${run.progress.streamingTail}${delta}`, Math.min(this.config.progress.maxMessageChars, 4000))
        run.updatedAt = now()
      },
    })
    run._session = session
    session.on('thread', info => {
      run.codex.threadId = info.threadId
      run.codex.model = info.model
      run.codex.provider = info.provider
      run.codex.effort = run.codex.requestedEffort || run.codex.effort || null
      this.#progress(run, { kind: 'thread', threadId: info.threadId })
    })
    session.on('failure', error => {
      if (run.finalized) return
      if (run._stopRequested) this.#forceStop(run, run._stopRequested.kind, run._stopRequested.reason)
      else this.#finalize(run, 'failed', { error: errorText(error) })
    })
    session.on('terminal', terminal => {
      void this.#handleTerminal(run, terminal).catch(error => {
        if (!run.finalized) this.#finalize(run, 'reviewFailed', { error: errorText(error) })
      })
    })
    await session.start(run.task)
    run._finalMessage = session.finalMessage
    if (run._stopRequested) {
      await this.requestStop(run, run._stopRequested.kind, run._stopRequested.reason)
    }
    if (run.finalized || run._stopRequested) return
    run.status = 'running'
    run.phase = 'codex'
    this.#progress(run, { kind: 'turn', status: 'inProgress', turnId: session.turnId })
    await this.#saveNow(run)
    run._executionTimer = this.#timer(run, () => {
      void this.requestStop(run, 'executionTimeout', `超过 execution.timeoutMs=${this.config.execution.timeoutMs}`)
    }, this.config.execution.timeoutMs)
  }

  async #handleTerminal(run, terminal) {
    if (run.finalized) return
    this.#clearTimer(run, run._executionTimer)
    run._finalMessage = run._session?.finalMessage || run._finalMessage
    run._diff = run._session?.diff || run._diff
    run.codex.terminal = {
      status: terminal.status,
      turnId: terminal.turnId,
      error: terminal.error,
      startedAt: terminal.startedAt,
      completedAt: terminal.completedAt,
      durationMs: terminal.durationMs,
    }
    run.progress.lastActivity = `Codex turn ${terminal.status}`
    this.#touch(run)
    if (run._stopRequested) {
      const status = run._stopRequested.kind === 'executionTimeout' ? 'timedOut' : 'cancelled'
      this.#finalize(run, status, { error: run._stopRequested.reason })
      return
    }
    if (terminal.status !== 'completed') {
      this.#finalize(run, terminal.status === 'interrupted' ? 'codexInterrupted' : 'codexFailed', {
        error: terminal.error ? `${terminal.error.message}${terminal.error.additionalDetails ? ` (${terminal.error.additionalDetails})` : ''}` : `Codex turn ${terminal.status}`,
      })
      return
    }
    run.codexCompleted = true
    run.status = 'reviewing'
    run.phase = 'preparingReview'
    run.progress.lastActivity = 'Codex 正常写完 turn，正在固定候选与复核基线'
    await this.#saveNow(run)
    await run._session?.close(this.config.execution.interruptGraceMs)
    if (run.finalized) return
    if (run._stopRequested) {
      const status = run._stopRequested.kind === 'executionTimeout' ? 'timedOut' : 'cancelled'
      this.#finalize(run, status, { error: run._stopRequested.reason })
      return
    }
    await this.#beginReview(run)
  }

  async #beginReview(run) {
    run.phase = 'freezingCandidate'
    run.review.status = 'capturingCandidate'
    run.review.startedAt = now()
    this.#touch(run)
    const after = await fingerprint(run.repo, {
      allowedSideEffectPaths: this.config.review.allowedSideEffectPaths,
      maxFiles: this.config.review.maxFingerprintFiles,
      maxHashFileBytes: this.config.review.maxHashFileBytes,
    })
    const changeFiles = diffFingerprints(run._baseline, after)
    run._reviewBaseline = after
    run.changes = {
      status: after.overflow ? 'capturedWithOverflow' : 'captured',
      count: changeFiles.length,
      files: changeFiles.slice(0, 2000),
      filesTruncated: changeFiles.length > 2000,
      fingerprint: fingerprintSummary(after, changeFiles),
      limitations: [
        ...(after.overflow ? [`工作区文件数超过 ${this.config.review.maxFingerprintFiles}，指纹不完整`] : []),
        ...(after.excludedCount ? [`${after.excludedCount} excluded paths were not fingerprinted`] : []),
      ],
    }
    if (run.finalized) return
    if (run._stopRequested) {
      const status = run._stopRequested.kind === 'executionTimeout' ? 'timedOut' : 'cancelled'
      this.#finalize(run, status, { error: run._stopRequested.reason })
      return
    }
    run.phase = 'review'
    run.status = 'reviewing'
    run.review.status = 'startingAgent'
    run.review.candidateFingerprint = run.changes.fingerprint
    this.#touch(run)
    let scope
    let restrictionDisposer
    let parsed
    let reviewerText = ''
    try {
      scope = await this.ctx.agents.create({
        sessionId: `codex-loop-review-${run.id}-${randomUUID().slice(0, 8)}`,
        meta: { cwd: run.repo, agentPreset: 'standard' },
        agentOptions: optionBag(this.config.review.provider, this.config.review.model, this.config.review.reasoningEffort),
      })
      run._reviewScope = scope
      if (run.finalized) return
      if (run._stopRequested) {
        const status = run._stopRequested.kind === 'executionTimeout' ? 'timedOut' : 'cancelled'
        this.#finalize(run, status, { error: run._stopRequested.reason })
        return
      }
      // Hard capability boundary: reviewer sees only the four plugin read/test tools.
      restrictionDisposer = scope.agent.ctx.tools.restrict({ allow: REVIEW_TOOL_NAMES })
      run.review.status = 'reviewing'
      this.#progress(run, { kind: 'review', detail: `独立 DSH Agent 开始复核 ${this.config.review.provider}/${this.config.review.model}` })
      const prompt = reviewPrompt(run, this.config)
      scope.agent.followup({
        id: randomUUID(),
        role: 'user',
        source: { kind: 'user' },
        content: [{ type: 'text', text: prompt }],
      })
      // followup only schedules the wake-up. Give the driver a chance to leave
      // idle before observing whenIdle(), otherwise an idle agent resolves it
      // before the queued review turn has started.
      await sleep(Math.min(100, Math.max(10, this.config.review.timeoutMs)))
      let reviewTimedOut = false
      run._reviewTimer = this.#timer(run, () => {
        reviewTimedOut = true
        run.review.timedOut = true
        try { scope.agent.cancel({ kind: 'user' }) } catch (error) { run.review.cancelError = errorText(error) }
      }, this.config.review.timeoutMs)
      await scope.agent.whenIdle()
      this.#clearTimer(run, run._reviewTimer)
      reviewerText = assistantText(scope.agent)
      if (run._stopRequested) {
        run.review.status = 'cancelled'
        const status = run._stopRequested.kind === 'executionTimeout' ? 'timedOut' : 'cancelled'
        this.#finalize(run, status, { error: run._stopRequested.reason })
        return
      }
      parsed = parseVerdict(reviewerText)
      if (reviewTimedOut) {
        run.review.status = 'timedOut'
        run.review.rawOutput = truncate(reviewerText, this.config.review.maxResultChars)
        this.#finalize(run, 'reviewTimedOut', { error: `review.timeoutMs=${this.config.review.timeoutMs}` })
        return
      }
      if (restrictionDisposer) restrictionDisposer()
      restrictionDisposer = null
      await scope.dispose()
      run._reviewScope = null
      scope = null

      let afterReview
      try {
        afterReview = await fingerprint(run.repo, {
          allowedSideEffectPaths: this.config.review.allowedSideEffectPaths,
          maxFiles: this.config.review.maxFingerprintFiles,
          maxHashFileBytes: this.config.review.maxHashFileBytes,
        })
        const unexpected = diffFingerprints(run._reviewBaseline, afterReview)
        run.review.reviewFingerprint = fingerprintSummary(afterReview, unexpected)
        run.review.unexpectedChanges = unexpected.slice(0, 2000)
        run.review.unexpectedChangesTruncated = unexpected.length > 2000
        if (unexpected.length) {
          run.review.status = 'invalidated'
          run.review.verdict = null
          run.review.summary = `Detected ${unexpected.length} unexpected non-artifact workspace changes during review; the old verdict is invalidated.`
          run.review.rawOutput = truncate(reviewerText, this.config.review.maxResultChars)
          this.#finalize(run, 'reviewInvalidated', { error: null })
          return
        }
      } catch (error) {
        run.review.status = 'failed'
        run.review.summary = '复核后无法再次采集工作区指纹，不能确认测试副作用边界。'
        run.review.rawOutput = truncate(reviewerText, this.config.review.maxResultChars)
        this.#finalize(run, 'reviewFailed', { error: errorText(error) })
        return
      }
      run.review.completedAt = now()
      run.review.rawOutput = truncate(reviewerText, this.config.review.maxResultChars)
      run.review.verdict = parsed.verdict
      run.review.summary = parsed.summary
      run.review.findings = parsed.findings
      run.review.tests = parsed.tests
      run.review.limitations = parsed.limitations
      run.review.status = parsed.verdict
      const entries = run.round < run.maxRounds
        ? selectNegotiationFindings(parsed.verdict, parsed.findings, this.config.review.negotiation) : []
      if (entries.length && !run.finalized && !run._stopRequested) {
        const negotiation = await this.#negotiate(run, entries)
        if (run.finalized) return
        if (!run._stopRequested) run.negotiation = negotiation
      }
      if (run.finalized) return
      if (run._stopRequested) {
        this.#forceStop(run, run._stopRequested.kind, run._stopRequested.reason)
        return
      }
      this.#finalize(run, reviewOutcome(parsed.verdict, run.negotiation))
    } finally {
      this.#clearTimer(run, run._reviewTimer)
      try { restrictionDisposer?.() } catch {}
      if (scope) {
        try { await scope.dispose() } catch {}
      }
      run._reviewScope = null
    }
  }

  async #negotiate(run, entries) {
    const { timeoutMs, model } = this.config.review.negotiation
    const startedAt = now()
    const empty = { agreed: [], disagreed: [], newFindings: [] }
    run.phase = 'negotiation'
    run.negotiation = { status: 'running', startedAt, ...empty }
    run.progress.lastActivity = 'Codex 正在只读协商复核意见'
    this.#touch(run)
    let session
    let timer
    let terminal
    let result
    try {
      const prompt = negotiationPrompt(run, this.config, entries)
      session = new CodexSession({
        executable: this.executable,
        repo: run.repo,
        model: model.trim() || this.config.execution.model.trim(),
        sandbox: 'read-only',
      }, { progress: () => {}, delta: () => {} })
      terminal = await new Promise((resolve, reject) => {
        run._cancelNegotiation = reason => reject(new Error(reason))
        timer = this.#timer(run, () => {
          reject(new Error(`协商超时：review.negotiation.timeoutMs=${timeoutMs}`))
        }, timeoutMs)
        session.once('terminal', resolve)
        session.once('failure', reject)
        session.start(prompt).catch(reject)
      })
      if (terminal.status !== 'completed') {
        throw new Error(`协商 Codex turn ${terminal.status}${terminal.error?.message ? `：${terminal.error.message}` : ''}`)
      }
      result = parseNegotiation(session.finalMessage, entries)
    } catch (error) {
      result = { status: 'failed', error: error instanceof Error ? error.message : String(error), ...empty }
    } finally {
      this.#clearTimer(run, timer)
      run._cancelNegotiation = null
      if (terminal) void session.close(this.config.execution.interruptGraceMs).catch(() => {})
      else session?.hardKill()
    }
    return { ...result, startedAt, completedAt: now() }
  }

  async requestStop(runOrId, kind = 'user', reason = '用户要求取消') {
    await this.ready
    const run = typeof runOrId === 'string' ? this.runs.get(runOrId) : runOrId
    if (!run) throw new Error('找不到该 runId')
    if (run.finalized || !ACTIVE.has(run.status)) return publicSnapshot(run)
    if (!run._stopRequested) run._stopRequested = { kind, reason, at: now() }
    run.progress.lastActivity = `收到停止请求: ${kind} — ${reason}`
    this.#touch(run)
    if (run.status === 'running' && run._session && run.codex.turnId) {
      try { await run._session.interrupt() }
      catch (error) { run.error = { code: 'INTERRUPT_REQUEST_FAILED', message: errorText(error) } }
    }
    if (run.status === 'reviewing' && run._reviewScope?.agent) {
      run.review.status = run.review.status === 'reviewing' ? 'cancelling' : run.review.status
      try { run._reviewScope.agent.cancel({ kind: 'user' }) }
      catch (error) { run.review.cancelError = errorText(error) }
    }
    run._cancelNegotiation?.(run._stopRequested.reason)
    if (!run._stopTimer && !run.finalized) {
      run._stopTimer = this.#timer(run, () => {
        if (!run.finalized) this.#forceStop(run, run._stopRequested?.kind || kind, run._stopRequested?.reason || reason)
      }, this.config.execution.interruptGraceMs + 1500)
    }
    return publicSnapshot(run)
  }

  #forceStop(run, kind, reason) {
    if (run.finalized) return
    if (kind === 'pluginUnloaded') {
      this.#finalize(run, 'lost', { error: reason })
      return
    }
    if (kind === 'executionTimeout') {
      this.#finalize(run, 'timedOut', { error: reason })
      return
    }
    this.#finalize(run, 'cancelled', { error: reason })
  }

  #finalize(run, status, info = {}) {
    if (run.finalized) return
    run.finalized = true
    run.status = status
    run.phase = 'terminal'
    run.updatedAt = now()
    run.error = info.error ? { message: String(info.error) } : null
    if (run.negotiation?.status === 'running') {
      const reason = run.error?.message || '运行已终止，停止只读协商。'
      run._cancelNegotiation?.(reason)
      run.negotiation = { ...run.negotiation, status: 'cancelled', error: reason, completedAt: run.updatedAt }
    }
    const verdict = run.review?.verdict || null
    const findings = run.review?.findings || []
    const maxRounds = run.maxRounds
    const finalRound = run.round >= maxRounds
    const stopRework = finalRound && verdict === 'needs_changes'
    const followUp = ['passed', 'negotiated', 'changesSuggested', 'reviewUncertain'].includes(status)
      ? reviewFollowUp(verdict, findings, run.negotiation) : null
    if (finalRound && followUp) {
      followUp.guidance.severityUncertain = '将严重度待确认的条目单独向用户报告，不再返工。'
    }
    let nextAction = null
    if (stopRework) {
      nextAction = `已达最大复核轮次（maxRounds=${maxRounds}），这是最后一轮；请只向用户报告结论与未修复的问题（按 p0/p1/p2 分类），不要再委派 Codex。`
    } else if (status === 'negotiated') {
      nextAction = followUp.reworkCandidates.length
        ? `${followUp.guidance.reworkCandidates} If delegating rework, pass reworkOf: "${run.id}".`
        : '没有可以直接返工的 p0/p1；不要仅因协商完成而启动返工。'
    } else if (status === 'changesSuggested') {
      nextAction = '请按 followUp 区分未协商的 p0/p1、建议和待确认项；不要把所有 findings 直接作为返工任务书。'
    } else if (status === 'reviewInvalidated') {
      nextAction = '候选在复核期间被其他写入改变；重新提交新的 Codex 任务以获得新的复核。'
    }
    run.result = {
      outcome: status,
      label: FINAL_LABELS[status] || status,
      message: status === 'passed'
        ? 'Codex 已正常写完 turn；独立 DSH GPT 复核未提出需要修改的缺陷。'
        : status === 'changesSuggested'
          ? (run.negotiation?.status === 'failed'
              ? `Read-only negotiation failed: ${run.negotiation.error}; falling back to review findings without automatic rework.`
              : 'Review returned needs_changes; findings were handed back without automatic rework.')
          : status === 'negotiated'
            ? 'Codex 已完成只读协商；主代理决定是否另行启动返工。'
            : run.review?.summary || run.error?.message || FINAL_LABELS[status] || status,
      codexCompleted: Boolean(run.codexCompleted),
      verdict,
      rootRunId: run.rootRunId,
      reworkOf: run.reworkOf,
      round: run.round,
      maxRounds,
      finalRound,
      ...(stopRework ? { remainingBySeverity: groupBySeverity(findings) } : {}),
      summary: run.review?.summary || null,
      findings,
      followUp,
      tests: run.review?.tests || [],
      limitations: run.review?.limitations || [],
      changedFiles: run.changes?.files || [],
      changedFilesTruncated: Boolean(run.changes?.filesTruncated),
      unexpectedReviewChanges: run.review?.unexpectedChanges || [],
      reviewStatus: run.review?.status || 'notStarted',
      nextAction,
    }
    if (isFailureOutcome(status)) {
      this.failureGates.arm({
        sessionId: run._originAgent?.id || run.originSessionId,
        runId: run.id,
        status,
        reason: run.result.message,
      })
    }
    this.#clearAllTimers(run)
    if (run._session) {
      if (run._session.rpc.child.exitCode === null) {
        if (status === 'cancelled' || status === 'timedOut' || status === 'lost') run._session.hardKill()
        else void run._session.close(this.config.execution.interruptGraceMs).catch(() => {})
      }
    }
    if (run._reviewScope?.agent) {
      try { run._reviewScope.agent.cancel({ kind: 'user' }) } catch {}
    }
    void run._saveChain?.catch(() => {})
    void this.#saveNow(run).then(() => this.#notify(run))
    try { run._doneResolve?.() } catch {}
  }

  #notificationText(run) {
    const result = run.result || {}
    const lines = [
      `[dsh-codex-loop 终态通知] ${run.id}`,
      `任务：${run.title}`,
      `状态：${run.status} → ${FINAL_LABELS[run.status] || run.status}`,
      `Codex 是否正常写完 turn：${run.codexCompleted ? '是' : '否'}`,
    ]
    if (result.finalRound) {
      lines.push(`⚠️ 已达最大复核轮次（maxRounds=${result.maxRounds}），停止返工。`)
    } else {
      lines.push(`round: ${run.round}`)
    }
    if (result.verdict) lines.push(`复核结论：${result.verdict}`)
    if (result.summary) lines.push(`摘要：${result.summary}`)

    const addFindings = (title, findings, isDisagreed = false) => {
      if (!findings?.length) return
      lines.push(`${title}：`)
      for (const entry of findings.slice(0, 12)) {
        const finding = isDisagreed ? entry.finding : entry
        const severity = `${finding.severity || '?'}${finding.severityUncertain ? ' / 严重度待确认' : ''}`
        const reason = isDisagreed ? `（理由：${truncate(entry.reason, 500)}）` : ''
        lines.push(`- [${severity}] ${finding.path || '?'}${finding.line ? `:${finding.line}` : ''} ${truncate(String(finding.issue || finding.message || ''), 500)}${reason}`)
      }
      if (findings.length > 12) lines.push(`- 另有 ${findings.length - 12} 条见 codex_status 详情`)
    }

    if (run.status === 'negotiated' && run.negotiation) {
      lines.push(`协商结果：${run.negotiation.agreed.length} 认可、${run.negotiation.disagreed.length} 不认可、${run.negotiation.newFindings.length} 新发现`)
      addFindings('Codex 认可', run.negotiation.agreed)
      addFindings('Codex 不认可', run.negotiation.disagreed, true)
      addFindings('Codex 新发现', run.negotiation.newFindings)
      lines.push(`If delegating rework, pass reworkOf: "${run.id}"`)
    }
    if (result.remainingBySeverity) {
      const { p0, p1, p2, uncertain } = result.remainingBySeverity
      addFindings('p0', p0)
      addFindings('p1', p1)
      addFindings('p2', p2)
      addFindings('严重度待确认', uncertain)
    }
    if (result.nextAction && !result.finalRound) lines.push(`建议动作：${result.nextAction}`)
    lines.push(`共 ${run.progress?.eventCount || 0} 个事件；可用 codex_status({ runId: "${run.id}" }) 查看详情，codex_cancel 可中止。`)
    return lines.join('\n')
  }

  async #notify(run) {
    if (this.shuttingDown) return
    if (isFailureOutcome(run.status)) {
      // Failure must not wake the paid DSH main agent. The durable run entry
      // and failure gate remain available through codex_status.
      run.notification = {
        status: 'suppressedFailure',
        at: now(),
        reason: '失败或中断终态不自动 follow-up；请通过 codex_status 查看，并由用户决定下一步。',
      }
      this.#touch(run)
      return
    }
    if (!this.config.notifyOnComplete) {
      run.notification = { status: 'disabled', at: now() }
      this.#touch(run)
      return
    }
    const agent = run._originAgent
    if (!agent) {
      run.notification = { status: 'noOriginAgent', at: now() }
      this.#touch(run)
      return
    }
    try {
      let text = this.#notificationText(run)
      if (agent.status === 'disposed') throw new Error(' initiating Agent 已销毁')
      agent.followup({
        id: randomUUID(),
        role: 'user',
        source: { kind: 'user' },
        content: [{ type: 'text', text }],
      })
      run.notification = { status: 'sent', at: now() }
    } catch (error) {
      run.notification = { status: 'failed', at: now(), error: errorText(error) }
    }
    this.#touch(run)
  }

  async status(runId, agent) {
    await this.ready
    const failureGate = this.failureGates.status(agent)
    if (runId) {
      const run = this.runs.get(runId)
      if (!run) throw new Error(`找不到 runId: ${runId}`)
      return { ...publicSnapshot(run), failureGate }
    }
    const all = [...this.runs.values()].sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)))
    return {
      active: all.filter(run => ACTIVE.has(run.status) && !run.finalized).map(run => ({
        runId: run.id, rootRunId: run.rootRunId, reworkOf: run.reworkOf, round: run.round, maxRounds: run.maxRounds, title: run.title, repo: run.repo, status: run.status, phase: run.phase,
        updatedAt: run.updatedAt, elapsedMs: Math.max(0, Date.now() - Date.parse(run.createdAt)),
        lastActivity: run.progress?.lastActivity || null, eventCount: run.progress?.eventCount || 0,
      })),
      recent: all.slice(0, 20).map(run => ({
        runId: run.id, rootRunId: run.rootRunId, reworkOf: run.reworkOf, round: run.round, maxRounds: run.maxRounds, title: run.title, repo: run.repo, status: run.status, phase: run.phase,
        updatedAt: run.updatedAt, verdict: run.review?.verdict || null, summary: run.review?.summary || run.error?.message || null,
      })),
      stateDir: this.stateDir,
      failureGate,
    }
  }

  reviewTarget(runId) {
    const run = this.runs.get(runId)
    if (!run || run.finalized || run.status !== 'reviewing' || !run.review || !['reviewing', 'startingAgent'].includes(run.review.status)) return null
    return { repo: run.repo, run }
  }

  async shutdown() {
    await this.ready.catch(() => {})
    this.shuttingDown = true
    const active = this.#active()
    for (const run of active) {
      try { run._reviewScope?.agent?.cancel({ kind: 'user' }) } catch {}
      run._session?.hardKill()
      this.#finalize(run, 'lost', { error: '插件重载或关闭；运行未完成，不续跑。' })
    }
    await Promise.allSettled(active.map(run => run._saveChain).filter(Boolean))
  }
}

export function apply(ctx, rawConfig = {}) {
  // Schemastery wraps volatile fields in refs, including defaults; unwrap both
  // the loader input and the validated result so service reads stay plain.
  const normalizeConfig = value => plainConfig(Config(plainConfig(value) || {}))
  let config = normalizeConfig(rawConfig)
  const service = new CodexLoopService(ctx, config)
  const disposers = []
  disposers.push(ctx.on('loader/volatile-update', () => {
    config = normalizeConfig(rawConfig)
    service.config = config
  }))
  disposers.push(ctx.tools.register({
    name: 'codex_start',
    description: 'Start a Codex task and return its runId. Same-repository active runs are rejected by default. Use replace: true only after explicit confirmation, and use newTask: true for a new root. For rework, pass reworkOf: "<runId>"; the plugin computes and enforces round, rootRunId, and maxRounds. round is only a legacy migration assertion.',
    parameters: params({
      repo: { type: 'string', description: 'Absolute path of the repository Codex may modify.' },
      task: { type: 'string', description: 'Self-contained coding task sent to Codex.' },
      title: { type: 'string', description: 'Optional human-readable task title.' },
      model: { type: 'string', description: 'Optional Codex model override.' },
      effort: { type: 'string', description: 'Optional Codex reasoning effort override.' },
      reworkOf: { type: 'string', description: 'Parent runId for rework. The plugin computes the next round and inherits rootRunId/maxRounds.' },
      newTask: { type: 'boolean', default: false, description: 'Explicitly start a new root lineage when no reworkOf is supplied. Required for replacing an active root.' },
      replace: { type: 'boolean', default: false, description: 'Default false. Only true permits replacing same-repository active runs, after all checks pass.' },
      round: { type: 'integer', description: 'Legacy migration assertion only. Omit it; it must match the plugin-computed value and never supplies the stored round.' },
    }, ['repo', 'task']),
    output: textOutput,
    async execute(args, exec) {
      const snapshot = await service.start(args, exec?.agent)
      return { content: `Codex 任务已创建并返回，异步执行中。后续无需网页：用 codex_status 获取进度，终态会自动通知。\nrunId: ${snapshot.runId}\n${JSON.stringify(snapshot, null, 2)}` }
    },
  }))
  disposers.push(ctx.tools.register({
    name: 'codex_status',
    description: '读取 dsh-codex-loop 的内存状态快照：不传 runId 返回活动任务与最近终态；传 runId 返回 Codex 计划、最近工具/命令/消息、token 用量、变更文件清单、复核结论、只读协商结果及错误。也返回当前会话的 failureGate；失败安全闸生效时为只读，不会自动唤醒主代理。状态来自 app-server 通知并保留在插件状态目录。',
    parameters: params({
      runId: { type: 'string', description: '可选；省略时列出活动与最近任务。' },
    }),
    output: textOutput,
    async execute(args, exec) {
      return { content: JSON.stringify(await service.status(args.runId, exec?.agent), null, 2) }
    },
  }))
  disposers.push(ctx.tools.register({
    name: 'codex_cancel',
    description: '显式取消一个活动的 Codex/复核任务：向 Codex 发送 turn/interrupt，若正在复核则取消 DSH 复核 Agent；若正在只读协商则终止协商进程。编码进程短暂宽限后仍未收敛会强制终止。取消不是回滚：已写文件、已运行测试副作用和已产生结论不会恢复。也可用于人工结束一个超时或有问题的任务。',
    parameters: params({
      runId: { type: 'string', description: '要取消的 runId。' },
      reason: { type: 'string', description: '可选取消原因，写入状态与通知。' },
    }, ['runId']),
    output: textOutput,
    async execute(args) {
      const run = await service.requestStop(args.runId, 'user', args.reason ? String(args.reason) : '用户显式取消')
      return { content: `取消请求已发送；不代表已经回滚。\n${JSON.stringify(run, null, 2)}` }
    },
  }))
  for (const definition of makeReviewTools(service, () => service.config)) {
    disposers.push(ctx.tools.register(definition))
  }
  // Monotonic gate: it runs after ordinary pre-execute policy and cannot be
  // overridden by another listener. Only the originating agent's session is
  // locked, and only while a failed Codex/review gate is present.
  disposers.push(ctx.tools.guard(exec => service.failureGates.checkTool(exec?.agent, exec?.name)))
  disposers.push(ctx.on('agent/inbox/inserted', payload => {
    service.failureGates.onInboxInserted(payload?.agent, payload?.message)
  }))
  ctx.effect(() => async () => {
    try { await service.shutdown() } catch {}
    for (const dispose of disposers.reverse()) {
      try { dispose() } catch {}
    }
  })
}
