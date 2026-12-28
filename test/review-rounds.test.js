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
const originSessionId = 'test-origin-session'
const manualRound = /(?:round\s*\+\s*1|(?:传(?:入)?|pass|supply|send|set)\s+(?:the\s+)?round\s*:)/i

async function waitFor(read, description) {
  const deadline = Date.now() + 5000
  do {
    const result = await read()
    if (result) return result
    await new Promise(resolve => setTimeout(resolve, 10))
  } while (Date.now() < deadline)
  assert.fail(`Timed out waiting for ${description}`)
}

async function makeHarness(t, { maxRounds = 2, maxConcurrentRuns = 4, verdict = 'needs_changes', v1Records = [] } = {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'codex-loop-guards-'))
  const repo = path.join(root, 'repo')
  const repo2 = path.join(root, 'repo2')
  const stateDir = path.join(root, 'state')
  let service
  const cleanup = async () => {
    const current = service
    service = null
    await current?.unload()
  }
  t.after(async () => {
    try { await cleanup() }
    finally { await fs.rm(root, { recursive: true, force: true }) }
  })
  await Promise.all([repo, repo2, stateDir].map(dir => fs.mkdir(dir)))
  for (const record of v1Records) {
    const timestamp = new Date().toISOString()
    await fs.writeFile(path.join(stateDir, `${record.runId}.json`), JSON.stringify({
      version: 1, repo: await fs.realpath(repo), task: 'old', title: 'old',
      phase: 'terminal', createdAt: timestamp, updatedAt: timestamp,
      codex: {}, progress: {}, changes: {}, notification: {}, ...record,
    }), 'utf8')
  }

  const held = new Map()
  const heldPrefix = 'Hold workspace turn: '
  function finish(session, status = 'completed') {
    session.terminalNotified = true
    session.emit('terminal', { status })
    session.rpc.child.emit('exit', 0, null)
  }
  const spawn = t.mock.method(childProcess, 'spawn', () => Object.assign(new EventEmitter(), {
    stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), exitCode: 0,
  }))
  syncBuiltinESMExports()
  const sessions = t.mock.method(CodexSession.prototype, 'start', async function (task) {
    this.turnId = 'stub-turn'
    if (this.options.sandbox === 'read-only') {
      this.finalMessage = JSON.stringify({
        agreed: [{ ref: 'f1', reason: 'confirmed' }, { ref: 'f2', reason: 'confirmed' }],
        disagreed: [], newFindings: [],
      })
    } else if (task.startsWith(heldPrefix)) {
      held.set(task, this)
      return
    }
    setImmediate(() => finish(this))
  })
  const interrupts = t.mock.method(CodexSession.prototype, 'interrupt', async function () {
    finish(this, 'interrupted')
  })
  t.after(() => {
    interrupts.mock.restore()
    sessions.mock.restore()
    spawn.mock.restore()
    syncBuiltinESMExports()
  })

  function install(roundCap) {
    const tools = new Map()
    const notifications = []
    const agent = { id: originSessionId, followup: message => notifications.push(message.content[0].text) }
    const rawConfig = { stateDir, maxConcurrentRuns, execution: { interruptGraceMs: 10 }, review: { maxRounds: roundCap } }
    const noop = () => {}
    let unload
    let volatileUpdate
    apply({
      tools: {
        register(tool) { tools.set(tool.name, tool); return () => tools.delete(tool.name) },
        guard: () => noop,
      },
      on: (event, handler) => {
        if (event === 'loader/volatile-update') volatileUpdate = handler
        return noop
      },
      effect: run => { unload = run() },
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
    }, rawConfig)
    return {
      tools, agent, notifications, unload,
      updateConfig(patch) { Object.assign(rawConfig, patch); volatileUpdate() },
    }
  }
  service = install(maxRounds)

  async function start(input = {}, sessionId = originSessionId) {
    const started = await service.tools.get('codex_start').execute({ repo, task: 'Implement a feature', ...input }, { agent: { ...service.agent, id: sessionId } })
    return JSON.parse(started.content.slice(started.content.indexOf('\n{') + 1))
  }

  async function status(runId) {
    return JSON.parse((await service.tools.get('codex_status').execute({ runId }, { agent: service.agent })).content)
  }

  async function readState(file) {
    return JSON.parse(await fs.readFile(path.join(stateDir, file), 'utf8'))
  }

  async function settle(runId) {
    // Observe the real follow-up and the subsequent write before checking side effects or unloading.
    return waitFor(async () => {
      const notification = service.notifications.find(text => text.startsWith(`[dsh-codex-loop 终态通知] ${runId}\n`))
      if (!notification) return
      const persisted = await readState(`${runId}.json`)
      if (persisted.notification?.status === 'sent') return { final: await status(runId), persisted, notification }
    }, `persisted terminal notification for ${runId}`)
  }

  async function waitRunning(runId) {
    return waitFor(async () => {
      const snapshot = await status(runId)
      return snapshot.status === 'running' && (await readState(`${runId}.json`)).status === 'running' && snapshot
    }, `persisted running status for ${runId}`)
  }

  return {
    repo2, stateDir, sessions, interrupts, spawn, start, status, readState, settle, waitRunning,
    get tools() { return service.tools },
    get notificationCount() { return service.notifications.length },
    hold(label, input = {}) { return start({ ...input, task: `${heldPrefix}${label}` }) },
    async release(run) {
      const session = held.get(run.task)
      assert.ok(session, `No held session for ${run.runId}`)
      finish(session)
      held.delete(run.task)
      return settle(run.runId)
    },
    updateConfig(patch) { service.updateConfig(patch) },
    async reload(roundCap) {
      const oldTools = service.tools
      await cleanup()
      assert.equal(oldTools.size, 0)
      service = install(roundCap)
      await status() // Wait for the new service to load its own records from disk.
    },
  }
}

function assertLineage(snapshot, rootRunId, reworkOf, round, maxRounds) {
  assert.deepEqual({ rootRunId: snapshot.rootRunId, reworkOf: snapshot.reworkOf, round: snapshot.round, maxRounds: snapshot.maxRounds },
    { rootRunId, reworkOf, round, maxRounds })
}

function assertResultLineage(snapshot) {
  assertLineage(snapshot.result, snapshot.rootRunId, snapshot.reworkOf, snapshot.round, snapshot.maxRounds)
  assert.equal(snapshot.result.finalRound, snapshot.round >= snapshot.maxRounds)
}

function stableStatus({ elapsedMs, ...snapshot }) {
  return snapshot
}

async function effects(h) {
  const { recent, failureGate } = await h.status()
  const runIds = recent.map(run => run.runId).sort()
  const runs = await Promise.all(runIds.map(async id => stableStatus(await h.status(id))))
  return {
    files: (await fs.readdir(h.stateDir)).filter(name => name.endsWith('.json')).sort(),
    runIds, runs, failureGate,
    starts: h.sessions.mock.callCount(),
    spawns: h.spawn.mock.callCount(),
    interrupts: h.interrupts.mock.callCount(),
    notifications: h.notificationCount,
  }
}

async function rejectsWithoutEffects(h, input, error) {
  const before = await effects(h)
  await assert.rejects(() => h.start(input), error)
  const after = await effects(h)
  assert.equal(after.starts, before.starts, 'a rejected request must not start a Codex session')
  assert.deepEqual(after, before, `side effects of rejected start: ${JSON.stringify(input)}`)
}

test('start schema and negotiated status/notification guide callers to the exact reworkOf run', { timeout: 10000 }, async t => {
  const h = await makeHarness(t)
  const { description, parameters } = h.tools.get('codex_start')
  const { reworkOf, newTask, replace, round } = parameters.properties
  assert.equal(reworkOf.type, 'string')
  assert.match(reworkOf.description, /Parent runId.*plugin computes the next round/)
  assert.equal(newTask.type, 'boolean')
  assert.equal(replace.type, 'boolean')
  assert.equal(replace.default, false)
  assert.equal(round.type, 'integer')
  assert.deepEqual(parameters.required, ['repo', 'task'])
  assert.match(description, /active runs are rejected by default/)
  assert.match(description, /reworkOf: "<runId>"; the plugin computes and enforces round/)
  assert.match(round.description, /legacy migration assertion only\. Omit it/i)
  for (const text of [description, ...Object.values(parameters.properties).map(property => property.description)]) {
    assert.doesNotMatch(text, manualRound)
  }

  const root = await h.start()
  await h.settle(root.runId)
  const child = await h.start({ reworkOf: root.runId, round: 1 })
  assertLineage(root, root.runId, null, 0, 2)
  assertLineage(child, root.runId, root.runId, 1, 2)
  const { final, persisted, notification } = await h.settle(child.runId)
  assertLineage(final, root.runId, root.runId, 1, 2)
  assert.deepEqual(persisted.result, final.result)
  assertResultLineage(final)
  assert.equal(final.result.outcome, 'negotiated')
  assert.equal(final.negotiation.status, 'completed')
  assert.equal(final.result.remainingBySeverity, undefined)
  for (const text of [final.result.nextAction, notification]) {
    assert.ok(text.includes(`reworkOf: "${child.runId}"`))
    assert.ok(!text.includes(`reworkOf: "${root.runId}"`))
    assert.doesNotMatch(text, manualRound)
    assert.doesNotMatch(text, /停止返工/)
  }
  assert.doesNotMatch(notification, /^round:\s*2\s*$/m)
})

test('same-repository runs stay active unless both replacement flags are explicitly true', { timeout: 10000 }, async t => {
  const h = await makeHarness(t, { verdict: 'pass' })
  const first = await h.hold('first')
  await h.waitRunning(first.runId)
  for (const input of [{}, { newTask: true }, { newTask: true, replace: false }, { newTask: 'true', replace: 'true' }]) {
    await rejectsWithoutEffects(h, input, /same-repository active task conflict/)
  }
  await rejectsWithoutEffects(h, { replace: true }, /new root requires newTask/)
  const replacement = await h.hold('replacement', { replace: true, newTask: true })
  await h.waitRunning(replacement.runId)
  assert.equal((await h.settle(first.runId)).final.status, 'cancelled')
  assert.equal(h.interrupts.mock.callCount(), 1)
  assertLineage(replacement, replacement.runId, null, 0, 2)
  assert.deepEqual((await h.status()).active.map(run => run.runId), [replacement.runId])
  await h.release(replacement)
})

test('active parents cannot be reworked or stopped, even with replace: true', { timeout: 10000 }, async t => {
  const h = await makeHarness(t, { verdict: 'pass' })
  const parent = await h.hold('active parent')
  await h.waitRunning(parent.runId)
  const reworkOf = parent.runId
  for (const flags of [{}, { replace: false }, { replace: true }]) {
    await rejectsWithoutEffects(h, { reworkOf, ...flags }, /parent is still active/)
    await rejectsWithoutEffects(h, { reworkOf, newTask: true, ...flags }, /mutually exclusive/)
  }
  assert.equal((await h.release(parent)).final.status, 'passed')
})

test('concurrent newTask requests admit exactly one run and perform no effects for the loser', { timeout: 10000 }, async t => {
  const h = await makeHarness(t, { verdict: 'pass' })
  const other = await h.hold('another repository', { repo: h.repo2 })
  await h.waitRunning(other.runId)
  const before = await effects(h)
  const results = await Promise.allSettled([
    h.hold('contender A', { newTask: true }), h.hold('contender B', { newTask: true }),
  ])
  const admitted = results.filter(result => result.status === 'fulfilled')
  const rejected = results.filter(result => result.status === 'rejected')
  assert.equal(admitted.length, 1)
  assert.equal(rejected.length, 1)
  assert.match(rejected[0].reason.message, /same-repository active task conflict/)
  const winner = admitted[0].value
  const running = await h.waitRunning(winner.runId)
  // The concurrent batch may add ONLY the winner's run, file and session.
  const runIds = [...before.runIds, winner.runId].sort()
  const runs = new Map([...before.runs, stableStatus(running)].map(run => [run.runId, run]))
  assert.deepEqual(await effects(h), {
    ...before, runIds, runs: runIds.map(id => runs.get(id)),
    files: [...before.files, `${winner.runId}.json`].sort(),
    starts: before.starts + 1, spawns: before.spawns + 1,
  })
  await h.release(winner)
  await h.release(other)
})

test('capacity precheck with another repository occupying the available slot does not cancel the old run', { timeout: 10000 }, async t => {
  const h = await makeHarness(t, { maxConcurrentRuns: 2, verdict: 'pass' })
  const other = await h.hold('other', { repo: h.repo2 })
  const first = await h.hold('same')
  await h.waitRunning(other.runId)
  await h.waitRunning(first.runId)
  h.updateConfig({ maxConcurrentRuns: 1 })
  await rejectsWithoutEffects(h, { replace: true, newTask: true }, /maxConcurrentRuns=1/)
  await h.release(first)
  await h.release(other)
})

test('history and invalid lineage requests are rejected without mutation, even when replacement is requested', { timeout: 10000 }, async t => {
  const h = await makeHarness(t, { verdict: 'pass' })
  const parent = await h.start()
  await h.settle(parent.runId)
  await rejectsWithoutEffects(h, {}, /history exists.*reworkOf.*newTask: true/)
  await rejectsWithoutEffects(h, { round: 1, newTask: true }, /requires reworkOf/)
  await rejectsWithoutEffects(h, { repo: h.repo2, reworkOf: parent.runId }, /another repository/)

  const active = await h.hold('new root', { newTask: true })
  await h.waitRunning(active.runId)
  assertLineage(active, active.runId, null, 0, 2)
  for (const reworkOf of ['', ' \t\n']) {
    await rejectsWithoutEffects(h, { reworkOf, replace: true }, /reworkOf must not be empty/)
  }
  for (const reworkOf of [null, 42]) {
    await rejectsWithoutEffects(h, { reworkOf, replace: true }, /reworkOf must be a string/)
  }
  await rejectsWithoutEffects(h, { reworkOf: 'codex-does-not-exist', replace: true }, /parent does not exist/)
  await rejectsWithoutEffects(h, { reworkOf: parent.runId, replace: true, round: 2 }, /computed value 1/)
  for (const round of [-1, 1.5, '1']) {
    await rejectsWithoutEffects(h, { reworkOf: parent.runId, replace: true, round }, /non-negative integer migration assertion/)
  }
  await rejectsWithoutEffects(h, { reworkOf: parent.runId, replace: false }, /same-repository active task conflict/)
  await h.release(active)
})

test('volatile maxRounds updates affect new roots only; both older chains inherit their snapshots', { timeout: 10000 }, async t => {
  const h = await makeHarness(t, { maxRounds: 2, verdict: 'pass' })
  const root = await h.start()
  await h.settle(root.runId)
  h.updateConfig({ review: { maxRounds: 4 } })
  const child = await h.start({ reworkOf: root.runId })
  assertLineage(child, root.runId, root.runId, 1, 2)
  assertResultLineage((await h.settle(child.runId)).final)

  const fresh = await h.start({ newTask: true })
  assertLineage(fresh, fresh.runId, null, 0, 4)
  assert.notEqual(fresh.runId, root.runId)
  assertResultLineage((await h.settle(fresh.runId)).final)

  h.updateConfig({ review: { maxRounds: 1 } })
  const freshChild = await h.start({ reworkOf: fresh.runId })
  assertLineage(freshChild, fresh.runId, fresh.runId, 1, 4)
  assertResultLineage((await h.settle(freshChild.runId)).final)
  const last = await h.start({ reworkOf: child.runId })
  assertLineage(last, root.runId, child.runId, 2, 2)
  const { final, notification } = await h.settle(last.runId)
  assertResultLineage(final)
  assert.equal(final.result.outcome, 'passed')
  assert.equal(final.result.nextAction, null)
  assert.equal(final.result.remainingBySeverity, undefined)
  assert.match(notification, /maxRounds=2.*停止返工/)
  assert.doesNotMatch(notification, /reworkOf:|后续动作：|再决定是否返工/)
})

test('v2 chain reloads into a new service, continues from its leaf, reviews at the cap and stays capped', { timeout: 10000 }, async t => {
  const h = await makeHarness(t)
  const root = await h.start()
  const rootDone = await h.settle(root.runId)
  const child = await h.start({ reworkOf: root.runId })
  const childDone = await h.settle(child.runId)

  await h.reload(9)
  for (const [run, done, parent, round] of [[root, rootDone, null, 0], [child, childDone, root.runId, 1]]) {
    const restored = await h.status(run.runId)
    assert.equal(restored.status, 'negotiated')
    assertLineage(restored, root.runId, parent, round, 2)
    assertLineage(done.persisted, root.runId, parent, round, 2)
    assert.equal(done.persisted.version, 2)
    assert.deepEqual(restored.result, done.persisted.result)
    assertResultLineage(restored)
  }
  const beforeFinal = h.sessions.mock.callCount()
  const last = await h.start({ reworkOf: child.runId })
  const { final, persisted, notification } = await h.settle(last.runId)
  assert.equal(h.sessions.mock.callCount(), beforeFinal + 1, 'the final round runs Codex but not negotiation')
  for (const snapshot of [last, final, persisted]) assertLineage(snapshot, root.runId, child.runId, 2, 2)
  assert.equal(persisted.version, 2)
  assertResultLineage(final)
  assert.equal(final.result.verdict, 'needs_changes')
  assert.equal(final.result.outcome, 'changesSuggested')
  assert.equal(final.negotiation, null)
  assert.deepEqual(final.result.followUp.reworkCandidates, [])
  assert.deepEqual(Object.fromEntries(Object.entries(final.result.remainingBySeverity)
    .map(([severity, entries]) => [severity, entries.map(finding => finding.path)])), {
    p0: ['p0.js'], p1: ['p1.js'], p2: ['p2.js'], uncertain: ['unknown.js'],
  })
  assert.match(final.result.nextAction, /maxRounds=2.*不要再委派 Codex/)
  assert.match(notification, /maxRounds=2.*停止返工/)
  assert.match(notification, /^p0：\n- \[p0\] p0\.js/m)
  assert.match(notification, /^p1：\n- \[p1\] p1\.js/m)
  assert.match(notification, /^p2：\n- \[p2\] p2\.js/m)
  assert.match(notification, /^严重度待确认：\n- \[p2 \/ 严重度待确认\] unknown\.js/m)
  for (const text of [final.result.nextAction, notification]) {
    assert.doesNotMatch(text, /reworkOf:/)
    assert.doesNotMatch(text, manualRound)
  }

  await h.reload(9)
  assert.deepEqual((await h.status(last.runId)).result, persisted.result)
  const active = await h.hold('unrelated new root', { newTask: true })
  await h.waitRunning(active.runId)
  await rejectsWithoutEffects(h, { reworkOf: root.runId, replace: true }, error => {
    assert.ok(error.message.includes(`parent ${root.runId} already has a direct child ${child.runId}`))
    assert.match(error.message, /latest leaf run as reworkOf/)
    return true
  })
  await rejectsWithoutEffects(h, { reworkOf: last.runId, replace: true }, /maxRounds=2/)
  await h.release(active)
})

test('v1 terminal result normalization preserves old outcomes and handles absent or malformed results', { timeout: 10000 }, async t => {
  const legacyId = n => `codex-00000000-0000-4000-8000-${String(n).padStart(12, '0')}`
  const oldResult = { outcome: 'passed', message: 'original pass', verdict: 'pass', tests: [{ name: 'legacy test' }], maxRounds: 2, round: 0, finalRound: true }
  const negotiated = { outcome: 'negotiated', nextAction: 'original next action', round: 0, maxRounds: 99, finalRound: false }
  const h = await makeHarness(t, { maxRounds: 9, verdict: 'pass', v1Records: [
    { runId: legacyId(1), status: 'passed', round: 1, result: oldResult },
    { runId: legacyId(2), status: 'negotiated', round: 3, maxRounds: 3, result: negotiated },
    { runId: legacyId(3), status: 'cancelled', round: -1 },
    { runId: legacyId(4), status: 'cancelled', round: 0, result: 'invalid' },
    { runId: legacyId(5), status: 'cancelled', round: 0, result: ['invalid'] },
    { runId: legacyId(6), status: 'cancelled', round: 0, result: null },
    { runId: legacyId(7), status: 'running', phase: 'codex', round: 2, originSessionId, result: { maxRounds: 2, outcome: 'passed' } },
  ] })
  for (const [id, status, original, round, cap] of [
    [1, 'passed', oldResult, 1, 2], [2, 'negotiated', negotiated, 3, 3],
    ...[3, 4, 5, 6].map(id => [id, 'cancelled', {}, 0, 9]),
  ]) {
    const runId = legacyId(id)
    const actual = await h.status(runId)
    assert.equal(actual.status, status)
    assert.equal(actual.phase, 'terminal')
    assertLineage(actual, runId, null, round, cap)
    assert.deepEqual(actual.result, { ...original, rootRunId: runId, reworkOf: null, round, maxRounds: cap, finalRound: round >= cap })
    assert.equal((await h.readState(`${runId}.json`)).version, 1, 'terminal migration is read-only')
  }
  const lostId = legacyId(7)
  const lost = await h.status(lostId)
  assert.equal(lost.status, 'lost')
  assert.equal(lost.error.code, 'DSH_RESTARTED')
  assertLineage(lost, lostId, null, 2, 2)
  assertResultLineage(lost)
  assert.equal(lost.result.outcome, 'lost')
  assert.equal((await h.readState(`${lostId}.json`)).version, 2)
  const gate = await waitFor(async () => {
    try { return (await h.readState('failure-gates.json')).gates[0] }
    catch (error) { if (error.code !== 'ENOENT') throw error }
  }, 'restored failure gate on disk')
  assert.equal(lost.failureGate.active, true)
  assert.deepEqual(lost.failureGate.gate, gate)
  assert.equal(gate.runId, lostId)
  assert.equal(h.sessions.mock.callCount(), 0)
  await rejectsWithoutEffects(h, { reworkOf: lostId }, /maxRounds=2/)

  const child = await h.start({ reworkOf: legacyId(1) }, 'unlocked-test-session')
  const { final, persisted } = await h.settle(child.runId)
  assert.equal(final.status, 'passed')
  assertLineage(final, legacyId(1), legacyId(1), 2, 2)
  assertResultLineage(final)
  assert.equal(persisted.version, 2)
  assertLineage(persisted, legacyId(1), legacyId(1), 2, 2)
})
