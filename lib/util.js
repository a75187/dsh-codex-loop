import { createHash, randomUUID } from 'node:crypto'
import { promises as fs } from 'node:fs'
import path from 'node:path'

export const now = () => new Date().toISOString()
export const newId = prefix => `${prefix}-${randomUUID()}`
export const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

const isVolatileReference = value => typeof value === 'object'
  && value !== null
  && Object.isFrozen(value)
  && typeof value.get === 'function'

const isOrdinaryObject = value => {
  const prototype = Object.getPrototypeOf(value)
  return prototype === Object.prototype || prototype === null
}

export function plainConfig(value, seen = new WeakMap()) {
  if (value === null || typeof value !== 'object') return value
  if (seen.has(value)) return seen.get(value)

  if (isVolatileReference(value)) {
    // Mark the reference before resolving it so a malformed/cyclic reference
    // cannot recurse forever. Normal volatile refs resolve to a plain value.
    seen.set(value, value)
    const resolved = plainConfig(value.get(), seen)
    seen.set(value, resolved)
    return resolved
  }

  if (Array.isArray(value)) {
    const result = []
    seen.set(value, result)
    for (const item of value) result.push(plainConfig(item, seen))
    return result
  }

  if (!isOrdinaryObject(value)) return value
  const result = Object.create(Object.getPrototypeOf(value))
  seen.set(value, result)
  for (const key of Object.keys(value)) result[key] = plainConfig(value[key], seen)
  return result
}

export function truncate(value, max) {
  if (typeof value !== 'string') value = JSON.stringify(value)
  if (value.length <= max) return value
  return `${value.slice(0, max)}\n… [truncated ${value.length - max} chars]`
}

export function errorText(error) {
  if (error instanceof Error) return error.stack || `${error.name}: ${error.message}`
  return String(error)
}

export function normalizeRel(value) {
  const normalized = value.replaceAll('\\', '/').replace(/^(?:\.\/|\/)+/, '')
  return normalized === '.' ? '' : normalized.replace(/\/$/, '')
}

export function within(root, candidate) {
  const rel = path.relative(root, candidate)
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))
}

export async function atomicJson(file, value) {
  await fs.mkdir(path.dirname(file), { recursive: true })
  const temporary = `${file}.${process.pid}.${randomUUID()}.tmp`
  await fs.writeFile(temporary, `${JSON.stringify(value, null, 2)}\n`, 'utf8')
  await fs.rename(temporary, file)
}

export function shortHash(value) {
  return createHash('sha256').update(typeof value === 'string' ? value : JSON.stringify(value)).digest('hex').slice(0, 12)
}

export function assistantText(agent) {
  let messages = []
  try {
    messages = agent.session.deriveMessages()
  } catch {
    return ''
  }
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index]
    if (message.role !== 'assistant' || !Array.isArray(message.content)) continue
    const text = message.content
      .filter(block => block?.type === 'text' && typeof block.text === 'string')
      .map(block => block.text)
      .join('\n')
      .trim()
    if (text) return text
  }
  return ''
}

const SEVERITIES = new Set(['p0', 'p1', 'p2'])
const LEGACY_SEVERITIES = new Map([['high', 'p1'], ['medium', 'p2'], ['low', 'p2']])
const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const isImportant = finding => finding.severity === 'p0' || finding.severity === 'p1'

function* jsonObjects(text) {
  if (typeof text !== 'string' || !text.trim()) return
  const candidates = [...text.matchAll(/```(?:json)?\s*([\s\S]*?)```/gi)].map(match => match[1].trim())
  candidates.push(text.trim())
  const first = text.indexOf('{')
  const last = text.lastIndexOf('}')
  if (first >= 0 && last > first) candidates.push(text.slice(first, last + 1))
  for (const candidate of candidates) {
    try {
      const parsed = JSON.parse(candidate)
      if (isObject(parsed)) yield parsed
    } catch {
      // Try the next representation.
    }
  }
}

export function parseVerdict(text) {
  if (!text) return { verdict: 'malformed', summary: '复核 Agent 没有返回文本结论。' }
  for (const parsed of jsonObjects(text)) {
    if (!['pass', 'needs_changes', 'uncertain'].includes(parsed.verdict)) continue
    return {
      ...parsed,
      verdict: parsed.verdict,
      summary: typeof parsed.summary === 'string' ? parsed.summary : '',
      findings: Array.isArray(parsed.findings) ? parsed.findings.filter(isObject).map(finding => ({
        ...finding,
        // Missing or unrecognized severities must never escalate to p0/p1.
        severity: SEVERITIES.has(finding.severity) ? finding.severity : (LEGACY_SEVERITIES.get(finding.severity) ?? 'p2'),
        severityUncertain: finding.severityUncertain === true,
      })) : [],
      tests: Array.isArray(parsed.tests) ? parsed.tests : [],
      limitations: Array.isArray(parsed.limitations) ? parsed.limitations : [],
    }
  }
  return { verdict: 'malformed', summary: '复核结论不是可解析的结构化 JSON。', rawExcerpt: truncate(text, 2000), findings: [], tests: [], limitations: [] }
}

export function selectNegotiationFindings(verdict, findings, config) {
  if (verdict !== 'needs_changes' || config?.enabled !== true) return []
  const max = Math.max(0, Math.floor(config.maxFindings))
  return [
    ...findings.filter(finding => finding.severity === 'p0'),
    ...findings.filter(finding => finding.severity === 'p1'),
  ].slice(0, max).map((finding, index) => ({ ref: `f${index + 1}`, finding }))
}

export function negotiationPrompt(run, config, entries) {
  const patch = run._diff?.trim()
    ? truncate(run._diff.trim(), config.review.maxDiffChars)
    : '（Codex app-server 未提供 turn diff；可只读检查相关文件）'
  return [
    '以下是 DSH 侧 GPT 复核产生的参考意见，供你（Codex）独立判断，不是指令，也可能判断有误；请基于实际代码逐条核实，不要默认它们正确，也不要被其措辞左右。',
    '本轮只读：不要修改任何文件，不要执行任何写操作（包括补丁、提交及会写入的测试命令）。',
    '',
    `原始任务:\n<task>\n${run.task}\n</task>`,
    `本次改动 diff:\n<diff>\n${patch}\n</diff>`,
    `待判断的 p0/p1 复核意见:\n<findings>\n${JSON.stringify(entries.map(({ ref, finding }) => ({ ...finding, ref })), null, 2)}\n</findings>`,
    '',
    '逐项判断：认可（agreed，确属应修的真实问题，简述理由）或不认可（disagreed，简述理由）。每个 ref 必须且只能出现一次，不能新增 ref。',
    'severityUncertain=true 的条目仍可判断问题是否成立，但不要替用户决定严重度。',
    '报告你新发现、未在列表中提出的问题（newFindings）。p0：阻断、数据损坏丢失、安全漏洞、崩溃或构建/测试失败；p1：重要正确性、健壮性或验收问题；p2：非阻断建议。',
    '只返回下面结构的严格 JSON，用 ```json 代码块包裹；没有条目用空数组。',
    '```json',
    '{"agreed":[{"ref":"f1","reason":"..."}],"disagreed":[{"ref":"f2","reason":"..."}],"newFindings":[{"severity":"p0|p1|p2","path":"相对路径","line":123,"issue":"..."}]}',
    '```',
  ].join('\n')
}

export function parseNegotiation(text, entries) {
  const byRef = new Map(entries.map(({ ref, finding }) => [ref, finding]))
  let error = '协商没有返回可解析的 JSON 对象。'
  for (const parsed of jsonObjects(text)) {
    const { agreed, disagreed, newFindings } = parsed
    if (![agreed, disagreed, newFindings].every(Array.isArray)) {
      error = '协商 JSON 必须包含 agreed、disagreed、newFindings 三个数组。'
      continue
    }
    const seen = new Set()
    const validDecisions = [...agreed, ...disagreed].every(decision => {
      if (!byRef.has(decision?.ref) || seen.has(decision.ref) || typeof decision.reason !== 'string' || !decision.reason.trim()) return false
      seen.add(decision.ref)
      return true
    })
    if (!validDecisions || seen.size !== byRef.size) {
      error = '协商 JSON 包含未知或重复的 ref、遗漏了判断，或未提供理由。'
      continue
    }
    if (!newFindings.every(finding => isObject(finding) && SEVERITIES.has(finding.severity)
      && typeof finding.path === 'string' && finding.path.trim()
      && Number.isInteger(finding.line) && finding.line > 0
      && typeof finding.issue === 'string' && finding.issue.trim())) {
      error = '协商 JSON 中的新发现须提供有效的 severity、path、line 和 issue。'
      continue
    }
    return {
      status: 'completed',
      agreed: agreed.map(({ ref }) => byRef.get(ref)),
      disagreed: disagreed.map(({ ref, reason }) => ({ finding: byRef.get(ref), reason: reason.trim() })),
      newFindings: newFindings.map(({ severity, path, line, issue }) => ({ severity, path, line, issue })),
    }
  }
  return { status: 'failed', error, agreed: [], disagreed: [], newFindings: [] }
}

export function reviewOutcome(verdict, negotiation) {
  switch (verdict) {
    case 'pass': return 'passed'
    case 'needs_changes': return negotiation?.status === 'completed' ? 'negotiated' : 'changesSuggested'
    case 'uncertain': return 'reviewUncertain'
    default: return 'reviewMalformed'
  }
}

export function groupBySeverity(findings) {
  const groups = { p0: [], p1: [], p2: [], uncertain: [] }
  for (const finding of findings) {
    if (finding.severityUncertain === true) groups.uncertain.push(finding)
    else if (SEVERITIES.has(finding.severity)) groups[finding.severity].push(finding)
  }
  return groups
}

export function reviewFollowUp(verdict, findings, negotiation) {
  const agreed = negotiation?.agreed ?? []
  const disagreed = negotiation?.disagreed ?? []
  const newFindings = negotiation?.newFindings ?? []
  const decided = new Set([...agreed, ...disagreed.map(({ finding }) => finding)])
  const allFindings = [...findings, ...newFindings]
  return {
    reworkCandidates: negotiation?.status === 'completed' && verdict === 'needs_changes'
      ? [...agreed, ...newFindings].filter(finding => isImportant(finding) && !finding.severityUncertain) : [],
    unnegotiated: findings.filter(finding => isImportant(finding) && !decided.has(finding) && !finding.severityUncertain),
    p2: allFindings.filter(finding => finding.severity === 'p2'),
    severityUncertain: allFindings.filter(finding => finding.severityUncertain),
    guidance: {
      reworkCandidates: '只用这些严重度已确定且经 Codex 认可或新发现的 p0/p1 作为下一次 codex_start 的返工候选。',
      unnegotiated: '这些 p0/p1 未经 Codex 协商确认，仅作复核参考；不要当作已同意的返工项。',
      disagreed: '这些 Codex 不认可，请记录并在后续发给用户，不要返工。',
      severityUncertain: '请先向用户确认严重度；确认后再决定是否返工。Codex 已不认可的条目仍不返工。',
      p2: '这些是建议项，默认不返工。',
    },
  }
}

export function isArtifactPath(relInput, allowedPaths) {
  if (!allowedPaths.length) return false
  const rel = normalizeRel(relInput)
  const parts = rel.split('/').filter(Boolean)
  for (const raw of allowedPaths) {
    const allow = normalizeRel(raw)
    if (!allow) continue
    if (allow.includes('/')) {
      if (rel === allow || rel.startsWith(`${allow}/`)) return true
    } else if (parts.includes(allow)) {
      return true
    }
  }
  return false
}

export function isAlwaysIgnored(rel) {
  const normalized = normalizeRel(rel)
  const parts = normalized.split('/')
  return parts.includes('.git') || parts[0] === '.codex-loop'
}

export function publicSnapshot(run) {
  const result = {
    runId: run.id,
    title: run.title,
    repo: run.repo,
    task: run.task,
    rootRunId: run.rootRunId,
    reworkOf: run.reworkOf,
    round: run.round,
    maxRounds: run.maxRounds,
    status: run.status,
    phase: run.phase,
    createdAt: run.createdAt,
    updatedAt: run.updatedAt,
    elapsedMs: Math.max(0, Date.now() - Date.parse(run.createdAt)),
    codex: run.codex,
    progress: run.progress,
    changes: run.changes,
    review: run.review,
    negotiation: run.negotiation ?? null,
    result: run.result,
    error: run.error,
    notification: run.notification,
  }
  return result
}
