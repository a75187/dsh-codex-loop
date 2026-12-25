import assert from 'node:assert/strict'
import test from 'node:test'
import { CodexSession } from '../lib/codex-session.js'
import { plainConfig } from '../lib/util.js'
import { Config } from '../lib/config.js'
import { isFailureOutcome } from '../lib/failure-gate.js'
import {
  groupBySeverity, isArtifactPath, negotiationPrompt, normalizeRel, parseNegotiation, parseVerdict, publicSnapshot,
  reviewFollowUp, reviewOutcome, selectNegotiationFindings, truncate, within,
} from '../lib/util.js'

test('plainConfig unwraps volatile references and recursively copies plain values', () => {
  const instance = new Date('2026-12-25T00:00:00.000Z')
  const volatile = value => Object.freeze({ get: () => value })
  const cyclic = { name: 'cycle' }
  cyclic.self = cyclic
  const input = Object.freeze({
    execution: Object.freeze({ model: volatile('gpt-test') }),
    review: { maxRounds: volatile(7), nested: [{ enabled: true }] },
    instance,
    cyclic,
  })

  const output = plainConfig(input)
  assert.deepEqual(output.execution, { model: 'gpt-test' })
  assert.deepEqual(output.review, { maxRounds: 7, nested: [{ enabled: true }] })
  assert.strictEqual(output.instance, instance)
  assert.strictEqual(output.cyclic.self, output.cyclic)
  assert.notStrictEqual(output.review, input.review)
  assert.notStrictEqual(output.review.nested, input.review.nested)
})

test('verdict parser accepts fenced JSON and normalizes optional arrays', () => {
  const text = '说明\n```json\n{"verdict":"needs_changes","summary":"有一个问题","findings":[{"line":2}]}\n```'
  const parsed = parseVerdict(text)
  assert.equal(parsed.verdict, 'needs_changes')
  assert.equal(parsed.summary, '有一个问题')
  assert.equal(parsed.findings.length, 1)
  assert.deepEqual(parsed.tests, [])
  assert.deepEqual(parsed.limitations, [])
})

test('verdict parser never turns malformed or unknown verdicts into pass', () => {
  assert.equal(parseVerdict('').verdict, 'malformed')
  assert.equal(parseVerdict('{"verdict":"looks_fine"}').verdict, 'malformed')
  assert.equal(parseVerdict('plain prose only').verdict, 'malformed')
})

test('verdict parser normalizes p0/p1/p2, uncertainty and legacy severities', () => {
  const input = [
    { severity: 'p0', severityUncertain: true, path: 'lib/a.js' },
    { severity: 'p1', severityUncertain: false },
    { severity: 'p2' },
    { severity: 'high' },
    { severity: 'medium', severityUncertain: true },
    { severity: 'low' },
    { severity: 'unknown', severityUncertain: 'true' },
    null,
  ]
  const parsed = parseVerdict(JSON.stringify({ verdict: 'needs_changes', findings: input }))
  assert.deepEqual(parsed.findings, [
    { severity: 'p0', severityUncertain: true, path: 'lib/a.js' },
    { severity: 'p1', severityUncertain: false },
    { severity: 'p2', severityUncertain: false },
    { severity: 'p1', severityUncertain: false },
    { severity: 'p2', severityUncertain: true },
    { severity: 'p2', severityUncertain: false },
    { severity: 'p2', severityUncertain: false },
  ])
})

const important = { severity: 'p1', path: 'lib/a.js', line: 2, issue: '重要问题', severityUncertain: false }
const blocker = { severity: 'p0', path: 'lib/b.js', line: 3, issue: '可能阻断', severityUncertain: true }
const suggestion = { severity: 'p2', path: 'lib/style.js', line: 4, issue: '命名建议', severityUncertain: false }
const findings = [important, blocker, suggestion]
const entries = [{ ref: 'f1', finding: blocker }, { ref: 'f2', finding: important }]
const fresh = { severity: 'p0', path: 'lib/new.js', line: 5, issue: '新发现的阻断问题' }
const freshSuggestion = { severity: 'p2', path: 'lib/new-style.js', line: 6, issue: '新增建议' }
const payload = {
  agreed: [{ ref: 'f1', reason: '问题存在，但严重度未定' }],
  disagreed: [{ ref: 'f2', reason: ' 有保护逻辑 ' }],
  newFindings: [fresh, freshSuggestion],
}

test('negotiation selects only p0/p1 for needs_changes and prioritizes p0 at the cap', () => {
  const config = { enabled: true, maxFindings: 2 }
  assert.deepEqual(selectNegotiationFindings('needs_changes', findings, config), entries)
  assert.deepEqual(selectNegotiationFindings('needs_changes', findings, { ...config, maxFindings: 1 }), entries.slice(0, 1))
  assert.deepEqual(selectNegotiationFindings('needs_changes', findings, { ...config, maxFindings: 0 }), [])
  assert.deepEqual(selectNegotiationFindings('needs_changes', [suggestion], config), [])
  assert.deepEqual(selectNegotiationFindings('needs_changes', findings, { ...config, enabled: false }), [])
  for (const verdict of ['pass', 'uncertain', 'malformed']) {
    assert.deepEqual(selectNegotiationFindings(verdict, findings, config), [])
  }
})

test('negotiation prompt is read-only reference, with bounded diff and stable refs', () => {
  const config = Config({ review: { maxDiffChars: 3 } })
  const prompt = negotiationPrompt({ task: '验收原始需求', _diff: 'abcdef' }, config, entries)
  assert.match(prompt, /参考意见.*不是指令/)
  assert.match(prompt, /不要修改任何文件，不要执行任何写操作/)
  assert.match(prompt, /验收原始需求/)
  assert.match(prompt, /<diff>\nabc\n… \[truncated 3 chars\]\n<\/diff>/)
  assert.doesNotMatch(prompt, /abcdef|lib\/style\.js/)
  const shown = JSON.parse(prompt.match(/<findings>\n([\s\S]+?)\n<\/findings>/)[1])
  assert.deepEqual(shown, [{ ...blocker, ref: 'f1' }, { ...important, ref: 'f2' }])
  assert.match(prompt, /```json\n{"agreed":.*"disagreed":.*"newFindings":.*\n```/)
})

test('negotiation parser resolves refs to original findings for fenced or bare JSON', () => {
  const json = JSON.stringify(payload)
  for (const text of [`说明\n\`\`\`json\n${json}\n\`\`\``, json]) {
    const parsed = parseNegotiation(text, entries)
    assert.equal(parsed.status, 'completed')
    assert.strictEqual(parsed.agreed[0], blocker)
    assert.strictEqual(parsed.disagreed[0].finding, important)
    assert.equal(parsed.disagreed[0].reason, '有保护逻辑')
    assert.deepEqual(parsed.newFindings, payload.newFindings)
  }
})

test('malformed or incomplete negotiation falls back without accepting partial decisions', () => {
  for (const text of [
    '',
    'not JSON',
    '{"agreed":[]}',
    JSON.stringify({ ...payload, disagreed: [] }),
    JSON.stringify({ ...payload, disagreed: [{ ref: 'f3', reason: 'unknown' }] }),
    JSON.stringify({ ...payload, disagreed: [{ ref: 'f1', reason: 'duplicate' }] }),
    JSON.stringify({ ...payload, disagreed: [{ ref: 'f2', reason: ' ' }] }),
    JSON.stringify({ ...payload, newFindings: [{ ...fresh, severity: 'high' }] }),
  ]) {
    const parsed = parseNegotiation(text, entries)
    assert.equal(parsed.status, 'failed')
    assert.match(parsed.error, /协商/)
    assert.deepEqual([parsed.agreed, parsed.disagreed, parsed.newFindings], [[], [], []])
    assert.equal(reviewOutcome('needs_changes', parsed), 'changesSuggested')
  }
})

test('only successful required negotiation changes the normal review outcome', () => {
  const success = { status: 'completed' }
  assert.equal(reviewOutcome('needs_changes', success), 'negotiated')
  assert.equal(reviewOutcome('needs_changes'), 'changesSuggested')
  assert.equal(reviewOutcome('needs_changes', { status: 'failed', error: 'timeout' }), 'changesSuggested')
  assert.equal(reviewOutcome('pass', success), 'passed')
  assert.equal(reviewOutcome('uncertain', success), 'reviewUncertain')
  assert.equal(reviewOutcome('malformed', success), 'reviewMalformed')
  assert.equal(isFailureOutcome('negotiated'), false)
  assert.equal(isFailureOutcome('changesSuggested'), false)
  assert.equal(isFailureOutcome('codexFailed'), true)
})

test('groups findings by severity without duplicating uncertain findings or changing their order', () => {
  const blocker = { severity: 'p0', severityUncertain: false }
  const important = { severity: 'p1' }
  const suggestion = { severity: 'p2' }
  const uncertain = { severity: 'p2', severityUncertain: true }
  const anotherImportant = { severity: 'p1', issue: 'another finding' }
  const findings = Object.freeze([important, uncertain, blocker, anotherImportant, suggestion])

  assert.deepEqual(groupBySeverity(findings), {
    p0: [blocker], p1: [important, anotherImportant], p2: [suggestion], uncertain: [uncertain],
  })
  assert.deepEqual(groupBySeverity([]), { p0: [], p1: [], p2: [], uncertain: [] })
})

test('follow-up separates eligible rework, disagreements, p2 and user-confirmed severity', () => {
  const accepted = { ...important, path: 'lib/accepted.js' }
  const omitted = { ...important, path: 'lib/omitted.js' }
  const negotiation = parseNegotiation(JSON.stringify({
    ...payload,
    agreed: [...payload.agreed, { ref: 'f3', reason: '确实影响验收' }],
  }), [...entries, { ref: 'f3', finding: accepted }])
  const followUp = reviewFollowUp('needs_changes', [...findings, accepted, omitted], negotiation)
  assert.deepEqual(followUp.reworkCandidates, [accepted, fresh])
  assert.deepEqual(followUp.unnegotiated, [omitted])
  assert.deepEqual(followUp.p2, [suggestion, freshSuggestion])
  assert.deepEqual(followUp.severityUncertain, [blocker])
  assert.match(followUp.guidance.disagreed, /发给用户.*不要返工/)
  assert.match(followUp.guidance.severityUncertain, /先向用户确认严重度/)
  assert.match(followUp.guidance.p2, /默认不返工/)
  assert.deepEqual(reviewFollowUp('needs_changes', findings, { status: 'failed' }).unnegotiated, [important])
  const snapshot = publicSnapshot({ id: 'codex-test', createdAt: new Date().toISOString(), negotiation, result: { followUp } })
  assert.deepEqual(snapshot.negotiation, negotiation)
  assert.deepEqual(snapshot.result.followUp, followUp)
})

test('CodexSession sends read-only sandbox when requested and preserves the coding default', async () => {
  for (const [sandbox, expected] of [[undefined, 'workspace-write'], ['read-only', 'read-only']]) {
    const requests = []
    const session = Object.create(CodexSession.prototype)
    session.options = { repo: 'same-repo', sandbox }
    session.rpc = {
      async request(method, params) {
        requests.push([method, params])
        if (method === 'thread/start') return { thread: { id: 'thread' } }
        if (method === 'turn/start') return { turn: { id: 'turn' } }
        return {}
      },
      notify() {},
    }
    await session.start('prompt')
    assert.deepEqual(requests.map(([method]) => method), ['initialize', 'thread/start', 'turn/start'])
    assert.deepEqual(requests[1][1], { cwd: 'same-repo', ephemeral: true, approvalPolicy: 'never', sandbox: expected })
    assert.equal(requests[2][1].threadId, 'thread')
  }
})

test('path helpers reject traversal and keep artifact boundaries explicit', () => {
  assert.equal(normalizeRel('.\\dist\\'), 'dist')
  assert.equal(within('C:\\repo', 'C:\\repo\\src\\a.js'), true)
  assert.equal(within('C:\\repo', 'C:\\repo-other\\a.js'), false)
  assert.equal(isArtifactPath('packages/a/node_modules/x.js', ['node_modules']), true)
  assert.equal(isArtifactPath('src/cacheable.js', ['cache']), false)
  assert.equal(isArtifactPath('docs/build/a.md', ['docs/build']), true)
  assert.equal(isArtifactPath('any', []), false)
})

test('truncate is bounded and marks omitted content', () => {
  const output = truncate('abcdef', 3)
  assert.match(output, /^abc/)
  assert.match(output, /truncated 3 chars/)
})

test('default Codex model and reviewer omit an unsupported effort and permit no tests', () => {
  const config = plainConfig(Config({}))
  assert.equal(config.execution.model, 'gpt-5.6-sol')
  assert.equal(config.review.provider, 'hy')
  assert.equal(config.review.model, 'gpt-5.5')
  assert.equal(config.review.reasoningEffort, '')
  assert.equal(config.review.maxRounds, 3)
  assert.deepEqual(config.review.testCommands, [])
  assert.deepEqual(config.review.negotiation, { enabled: true, timeoutMs: 900000, maxFindings: 50, model: '' })
  assert.deepEqual(plainConfig(Config({ review: { negotiation: { enabled: false, model: 'alternate' } } })).review.negotiation,
    { enabled: false, timeoutMs: 900000, maxFindings: 50, model: 'alternate' })
  assert.equal(config.failureGate.authorizationMarker, '[codex-direct-allow]')
  assert.equal(Config({ failureGate: { authorizationMarker: '授权由我直接实现' } }).failureGate.authorizationMarker, '授权由我直接实现')
})
