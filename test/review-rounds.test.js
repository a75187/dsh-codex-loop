import assert from 'node:assert/strict'
import childProcess from 'node:child_process'
import { EventEmitter } from 'node:events'
import { promises as fs } from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import { PassThrough } from 'node:stream'
import test from 'node:test'
import { CodexSession } from '../lib/codex-session.js'
import { apply } from '../lib/index.js'

const findings = [
  { severity: 'p0', path: 'p0.js', issue: 'blocker' },
  { severity: 'p1', path: 'p1.js', issue: 'important' },
  { severity: 'p2', path: 'p2.js', issue: 'suggestion' },
  { severity: 'p2', severityUncertain: true, path: 'unknown.js', issue: 'uncertain' },
]

async function runReview(t, input, verdict) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'codex-loop-round-'))
  const repo = path.join(root, 'repo')
  const stateDir = path.join(root, 'state')
  t.after(() => fs.rm(root, { recursive: true, force: true }))
  await fs.mkdir(repo)

  const tools = new Map()
  const noop = () => {}
  let cleanup
  apply({
    tools: {
      register(tool) {
        tools.set(tool.name, tool)
        return noop
      },
      guard: () => noop,
    },
    on: () => noop,
    effect: run => { cleanup = run() },
    agents: {
      create: async () => ({
        dispose: noop,
        agent: {
          ctx: { tools: { restrict: () => noop } },
          followup: noop,
          whenIdle: async () => {},
          session: { deriveMessages: () => [{
            role: 'assistant',
            content: [{ type: 'text', text: JSON.stringify({ verdict, summary: 'review', findings }) }],
          }] },
        },
      }),
    },
  }, { stateDir, execution: { interruptGraceMs: 10 }, review: { maxRounds: 2 } })

  try {
    let receiveNotification
    const notification = new Promise(resolve => { receiveNotification = resolve })
    const start = tools.get('codex_start')
    assert.equal(start.parameters.properties.round.type, 'integer')
    assert.ok(!start.parameters.required.includes('round'))
    const started = await start.execute({ repo, task: 'Implement a feature', ...input }, {
      agent: { followup: message => receiveNotification(message.content[0].text) },
    })
    const snapshot = JSON.parse(started.content.slice(started.content.indexOf('\n{') + 1))
    const text = await notification
    const status = await tools.get('codex_status').execute({ runId: snapshot.runId })
    const persisted = JSON.parse(await fs.readFile(path.join(stateDir, `${snapshot.runId}.json`), 'utf8'))
    return { snapshot, status: JSON.parse(status.content), persisted, text }
  } finally {
    await cleanup()
  }
}

test('review round limit through codex_start, codex_status and notifications', { timeout: 10000 }, async t => {
  // Stub the process transport and turns; keep the actual plugin review and notification flow.
  const spawn = t.mock.method(childProcess, 'spawn', () => Object.assign(new EventEmitter(), {
    stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), exitCode: 0,
  }))
  syncBuiltinESMExports()
  t.after(() => {
    spawn.mock.restore()
    syncBuiltinESMExports()
  })
  const sessions = t.mock.method(CodexSession.prototype, 'start', async function () {
    if (this.options.sandbox === 'read-only') {
      this.finalMessage = JSON.stringify({
        agreed: [{ ref: 'f1', reason: 'confirmed' }, { ref: 'f2', reason: 'confirmed' }],
        disagreed: [],
        newFindings: [],
      })
    }
    setImmediate(() => {
      this.terminalNotified = true
      this.emit('terminal', { status: 'completed' })
      this.rpc.child.emit('exit', 0, null)
    })
  })

  for (const [name, input, round] of [
    ['omitted', {}, 0], ['negative', { round: -1 }, 0], ['fractional', { round: 1.5 }, 0],
    ['non-numeric', { round: '1' }, 0], ['valid', { round: 1 }, 1],
  ]) {
    await t.test(`${name} round continues normal negotiation below the cap`, async t => {
      const { snapshot, status, text } = await runReview(t, input, 'needs_changes')
      assert.equal(snapshot.round, round)
      assert.equal(status.round, round)
      assert.equal(status.result.round, round)
      assert.equal(status.result.maxRounds, 2)
      assert.equal(status.result.finalRound, false)
      assert.equal(status.result.outcome, 'negotiated')
      assert.equal(status.negotiation.status, 'completed')
      assert.equal(status.result.remainingBySeverity, undefined)
      assert.match(text, new RegExp(`round: ${round + 1}`))
      assert.doesNotMatch(text, /停止返工/)
    })
  }

  for (const round of [2, 3]) {
    await t.test(`needs_changes at round ${round} skips negotiation and reports remaining issues`, async t => {
      const startedBefore = sessions.mock.callCount()
      const { snapshot, status, persisted, text } = await runReview(t, { round }, 'needs_changes')
      assert.equal(sessions.mock.callCount() - startedBefore, 1)
      assert.equal(snapshot.round, round)
      assert.equal(status.round, round)
      assert.equal(persisted.round, round)
      assert.equal(status.negotiation, null)
      assert.equal(status.result.outcome, 'changesSuggested')
      assert.equal(status.result.round, round)
      assert.equal(status.result.maxRounds, 2)
      assert.equal(status.result.finalRound, true)
      assert.deepEqual(status.result.followUp.reworkCandidates, [])
      assert.deepEqual(Object.fromEntries(Object.entries(status.result.remainingBySeverity)
        .map(([severity, entries]) => [severity, entries.map(finding => finding.path)])), {
        p0: ['p0.js'], p1: ['p1.js'], p2: ['p2.js'], uncertain: ['unknown.js'],
      })
      assert.match(status.result.nextAction, /maxRounds=2.*不要再委派 Codex/)
      assert.match(text.split('\n')[4], /⚠️.*maxRounds=2.*停止返工/)
      assert.match(text, /^p0：\n- \[p0\] p0\.js/m)
      assert.match(text, /^p1：\n- \[p1\] p1\.js/m)
      assert.match(text, /^p2：\n- \[p2\] p2\.js/m)
      assert.match(text, /^严重度待确认：\n- \[p2 \/ 严重度待确认\] unknown\.js/m)
    })
  }

  await t.test('a pass at the cap remains a normal pass', async t => {
    const { status, text } = await runReview(t, { round: 2 }, 'pass')
    assert.equal(status.result.finalRound, true)
    assert.equal(status.result.outcome, 'passed')
    assert.equal(status.result.remainingBySeverity, undefined)
    assert.equal(status.result.nextAction, null)
    assert.match(text, /maxRounds=2.*停止返工/)
    assert.doesNotMatch(text, /后续动作：|再决定是否返工/)
  })
})
