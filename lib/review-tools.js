import { spawn } from 'node:child_process'
import { promises as fs } from 'node:fs'
import path from 'node:path'
import { isAlwaysIgnored, isArtifactPath, normalizeRel, truncate, within } from './util.js'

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

function publicParameters(properties, required = []) {
  return { type: 'object', properties, required, additionalProperties: false }
}

async function resolveRun(service, runId) {
  const target = service.reviewTarget(runId)
  if (!target) throw new Error('该 runId 当前没有正在进行的复核。复核工具只对活动的 reviewing run 可用。')
  return target
}

async function safeExisting(repo, relInput) {
  const rel = normalizeRel(typeof relInput === 'string' && relInput.trim() ? relInput.trim() : '.')
  if (path.isAbsolute(relInput || '') || relInput?.includes('\0')) throw new Error('路径必须是仓库内相对路径')
  const candidate = path.resolve(repo, rel)
  if (!within(repo, candidate)) throw new Error('路径越出所提交的仓库')
  const real = await fs.realpath(candidate)
  if (!within(repo, real)) throw new Error('链接指向所提交仓库之外，已拒绝')
  return { rel, absolute: real }
}

async function listFiles(repo, options) {
  const result = []
  let overflow = false
  async function walk(dir, prefix, depth) {
    if (overflow) return
    let entries
    try {
      entries = await fs.readdir(dir, { withFileTypes: true })
    } catch {
      return
    }
    entries.sort((a, b) => a.name.localeCompare(b.name))
    for (const entry of entries) {
      if (overflow || result.length >= options.limit) return
      const rel = normalizeRel(`${prefix}/${entry.name}`)
      if (isAlwaysIgnored(rel) || isArtifactPath(rel, options.allowedSideEffectPaths)) continue
      if (entry.isSymbolicLink()) continue
      if (entry.isDirectory()) {
        if (depth < options.maxDepth) result.push(`${rel}/`)
        await walk(path.join(dir, entry.name), rel, depth + 1)
      } else if (entry.isFile()) {
        if (options.extensions?.length && !options.extensions.some(ext => rel.toLowerCase().endsWith(ext.toLowerCase()))) continue
        result.push(rel)
      }
      if (result.length >= options.limit) {
        overflow = true
        return
      }
    }
  }
  if (options.maxDepth > 0) await walk(repo, '', 1)
  return { entries: result.slice(0, options.limit), truncated: overflow }
}

function displayResult(run) {
  return { content: '```json\n' + JSON.stringify(run, null, 2) + '\n```' }
}

export function makeReviewTools(service, getConfig) {
  const listTool = {
    name: 'codex_review_list',
    description: 'List source files/directories inside the repository of an ACTIVE dsh-codex-loop review. Read-only; generated build directories, .git and symlinks are hidden.',
    parameters: publicParameters({
      runId: { type: 'string', description: 'The reviewing run id supplied in the review request.' },
      path: { type: 'string', description: 'Repository-relative directory; default is repository root.' },
      maxDepth: { type: 'number', description: 'Directory depth, default 2, maximum 6.' },
      limit: { type: 'number', description: 'Maximum returned entries, default 200, maximum 1000.' },
    }, ['runId']),
    output: textOutput,
    async execute(args) {
      const target = await resolveRun(service, args.runId)
      const config = getConfig()
      if (typeof args.path === 'string') {
        const selected = await safeExisting(target.repo, args.path)
        const root = (await fs.stat(selected.absolute)).isDirectory()
        if (!root) return displayResult({ error: 'Not a directory' })
        const relEntries = await listFiles(selected.absolute, {
          maxDepth: Math.max(1, Math.min(6, Math.trunc(args.maxDepth || 2))),
          limit: Math.max(1, Math.min(1000, Math.trunc(args.limit || 200))),
          allowedSideEffectPaths: config.review.allowedSideEffectPaths,
        })
        return displayResult({ path: selected.rel || '.', entries: relEntries.entries.map(entry => `${selected.rel ? `${selected.rel}/` : ''}${entry}`), truncated: relEntries.truncated })
      }
      const listed = await listFiles(target.repo, {
        maxDepth: Math.max(1, Math.min(6, Math.trunc(args.maxDepth || 2))),
        limit: Math.max(1, Math.min(1000, Math.trunc(args.limit || 200))),
        allowedSideEffectPaths: config.review.allowedSideEffectPaths,
      })
      return displayResult(listed)
    },
  }

  const readTool = {
    name: 'codex_review_read',
    description: 'Read UTF-8 source text from the repository of an ACTIVE dsh-codex-loop review. Read-only, bounded lines and bytes, no absolute paths or traversal.',
    parameters: publicParameters({
      runId: { type: 'string' },
      path: { type: 'string', description: 'Repository-relative file path.' },
      offset: { type: 'number', description: '1-based first line; default 1.' },
      limit: { type: 'number', description: 'Line count; default 200, maximum 2000.' },
    }, ['runId', 'path']),
    output: textOutput,
    async execute(args) {
      const target = await resolveRun(service, args.runId)
      const selected = await safeExisting(target.repo, args.path)
      const stat = await fs.stat(selected.absolute)
      if (!stat.isFile()) throw new Error('不是普通文件')
      if (stat.size > 4 * 1024 * 1024) throw new Error(`文件 ${stat.size} 字节，超过只读工具 4 MiB 上限`)
      const bytes = await fs.readFile(selected.absolute)
      if (bytes.includes(0)) throw new Error('二进制文件不通过文本 read 工具返回')
      const offset = Math.max(1, Math.trunc(args.offset || 1))
      const limit = Math.max(1, Math.min(2000, Math.trunc(args.limit || 200)))
      const lines = bytes.toString('utf8').split(/\r?\n/)
      const selectedLines = lines.slice(offset - 1, offset - 1 + limit)
      let content = selectedLines.map((line, index) => `${offset + index}: ${truncate(line, 2000)}`).join('\n')
      let remaining = 100000 - Buffer.byteLength(content, 'utf8')
      if (remaining < 0) {
        while (Buffer.byteLength(content, 'utf8') > 100000) content = content.slice(0, Math.floor(content.length * 0.9))
      }
      return displayResult({ path: selected.rel, totalLines: lines.length, offset, returnedLines: selectedLines.length, content })
    },
  }

  const searchTool = {
    name: 'codex_review_search',
    description: 'Search repository source text by regular expression for an ACTIVE dsh-codex-loop review. Read-only and bounded; excludes generated directories.',
    parameters: publicParameters({
      runId: { type: 'string' },
      pattern: { type: 'string', description: 'JavaScript regular expression.' },
      path: { type: 'string', description: 'Optional repository-relative subdirectory.' },
      extensions: { type: 'array', items: { type: 'string' }, description: 'Optional extensions such as [".ts", ".js"].' },
      caseSensitive: { type: 'boolean' },
      maxResults: { type: 'number', description: 'Default 60, maximum 200.' },
    }, ['runId', 'pattern']),
    output: textOutput,
    async execute(args) {
      const target = await resolveRun(service, args.runId)
      const config = getConfig()
      let regex
      try {
        regex = new RegExp(args.pattern, args.caseSensitive === false ? 'i' : '')
      } catch (error) {
        throw new Error(`无效正则: ${error.message}`)
      }
      const base = args.path ? await safeExisting(target.repo, args.path) : { absolute: target.repo, rel: '' }
      if (!(await fs.stat(base.absolute)).isDirectory()) throw new Error('搜索 path 必须是目录')
      const listed = await listFiles(base.absolute, {
        maxDepth: 100,
        limit: 100000,
        extensions: Array.isArray(args.extensions) ? args.extensions.map(ext => String(ext).startsWith('.') ? String(ext) : `.${ext}`) : undefined,
        allowedSideEffectPaths: config.review.allowedSideEffectPaths,
      })
      const maxResults = Math.max(1, Math.min(200, Math.trunc(args.maxResults || 60)))
      const matches = []
      let scanned = 0
      let skippedLarge = 0
      for (const entry of listed.entries) {
        if (entry.endsWith('/') || matches.length >= maxResults) continue
        const absolute = path.join(base.absolute, entry)
        let stat
        try { stat = await fs.stat(absolute) } catch { continue }
        if (!stat.isFile() || stat.size > 2 * 1024 * 1024) {
          if (stat?.size > 2 * 1024 * 1024) skippedLarge++
          continue
        }
        scanned++
        let text
        try { text = await fs.readFile(absolute, 'utf8') } catch { continue }
        if (text.includes('\0')) continue
        const lines = text.split(/\r?\n/)
        for (let index = 0; index < lines.length && matches.length < maxResults; index++) {
          regex.lastIndex = 0
          if (regex.test(lines[index])) {
            matches.push(`${base.rel ? `${base.rel}/` : ''}${entry}:${index + 1}:${truncate(lines[index].trim(), 800)}`)
          }
        }
      }
      return displayResult({ pattern: args.pattern, matches, scannedFiles: scanned, truncated: listed.truncated || matches.length >= maxResults, skippedLargeFiles: skippedLarge })
    },
  }

  const testTool = {
    name: 'codex_review_test',
    description: 'Run ONLY the test commands allowlisted in dsh-codex-loop configuration, scoped to an ACTIVE review repository. No shell, no arbitrary commands. Files generated outside configured side-effect paths invalidate the review.',
    parameters: publicParameters({
      runId: { type: 'string' },
      name: { type: 'string', description: 'Optional configured test name; omit to run all allowlisted commands in order.' },
    }, ['runId']),
    output: textOutput,
    async execute(args, exec) {
      const target = await resolveRun(service, args.runId)
      const config = getConfig()
      const commands = config.review.testCommands || []
      if (!commands.length) {
        return displayResult({ enabled: false, message: '没有配置允许的测试命令（review.testCommands 为空）。请通过静态检查和阅读完成复核。' })
      }
      let selected = args.name ? commands.filter(command => command.name === args.name) : commands
      if (!selected.length) throw new Error(`没有名为 ${args.name} 的允许测试。已配置: ${commands.map(x => x.name).join(', ')}`)
      const results = []
      for (const cfg of selected) {
        if (!cfg.command || cfg.command.includes('\0')) throw new Error(`配置的测试命令无效: ${cfg.name}`)
        const cwd = path.resolve(target.repo, cfg.cwd || '.')
        if (!within(target.repo, await fs.realpath(cwd))) throw new Error(`测试 ${cfg.name} 的 cwd 越出仓库`)
        const reviewBudgetMs = Number(config.review.timeoutMs) > 0 ? Number(config.review.timeoutMs) : 600000
        const requestedTimeoutMs = Number(cfg.timeoutMs) > 0 ? Number(cfg.timeoutMs) : 120000
        const timeoutMs = Math.max(1000, Math.min(reviewBudgetMs, requestedTimeoutMs))
        const started = Date.now()
        const outcome = await new Promise(resolve => {
          let stdout = ''
          let stderr = ''
          const cap = 60000
          const child = spawn(cfg.command, Array.isArray(cfg.args) ? cfg.args : [], {
            cwd, env: process.env, shell: false, windowsHide: true,
            stdio: ['ignore', 'pipe', 'pipe'],
          })
          let timedOut = false
          let spawnError = null
          const timer = setTimeout(() => {
            timedOut = true
            if (process.platform === 'win32' && child.pid) spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' }).on('error', () => child.kill())
            else child.kill('SIGKILL')
          }, timeoutMs)
          const abort = () => child.kill()
          exec?.signal?.addEventListener('abort', abort, { once: true })
          child.stdout.on('data', data => { if (stdout.length < cap) stdout += data.toString('utf8') })
          child.stderr.on('data', data => { if (stderr.length < cap) stderr += data.toString('utf8') })
          child.once('error', error => {
            spawnError = error
            clearTimeout(timer)
            exec?.signal?.removeEventListener('abort', abort)
            resolve({ exitCode: null, timedOut, error: error.message, stdout, stderr })
          })
          child.once('exit', (code, signal) => {
            clearTimeout(timer)
            exec?.signal?.removeEventListener('abort', abort)
            resolve({ exitCode: code, signal, timedOut, error: spawnError?.message || null, stdout, stderr })
          })
        })
        results.push({
          name: cfg.name,
          command: [cfg.command, ...(cfg.args || [])].join(' '),
          cwd: normalizeRel(path.relative(target.repo, cwd)) || '.',
          durationMs: Date.now() - started,
          exitCode: outcome.exitCode,
          signal: outcome.signal || null,
          timedOut: outcome.timedOut,
          error: outcome.error,
          stdout: truncate(outcome.stdout, 20000),
          stderr: truncate(outcome.stderr, 20000),
          ok: !outcome.timedOut && !outcome.error && outcome.exitCode === 0,
        })
        if (results.at(-1).timedOut || results.at(-1).exitCode !== 0) break
        if (exec?.signal?.aborted) break
      }
      return displayResult({ enabled: true, results })
    },
  }

  return [listTool, readTool, searchTool, testTool]
}
