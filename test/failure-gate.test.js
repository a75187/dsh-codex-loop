import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import {
  DEFAULT_AUTHORIZATION_MARKER,
  FAILURE_OUTCOMES,
  FailureGates,
  authorizesDirectImplementation,
  isFailureOutcome,
  isGenuineUserMessage,
} from '../lib/failure-gate.js'

const human = (text, extra = {}) => ({
  id: extra.id || 'u1',
  role: 'user',
  source: { kind: 'user', rpcId: 'rpc-1' },
  content: [{ type: 'text', text }],
})

const synthetic = text => ({
  id: 'plugin-followup',
  role: 'user',
  source: { kind: 'user' },
  content: [{ type: 'text', text }],
})

const agent = { id: 'session-1' }

test('failed outcomes are classified; cancellation and successful reviews are not', () => {
  for (const status of ['codexFailed', 'failed', 'codexInterrupted', 'timedOut', 'lost', 'reviewFailed', 'reviewTimedOut', 'reviewMalformed', 'reviewInvalidated']) {
    assert.equal(isFailureOutcome(status), true, status)
    assert.equal(FAILURE_OUTCOMES.has(status), true)
  }
  for (const status of ['cancelled', 'passed', 'changesSuggested', 'reviewUncertain']) {
    assert.equal(isFailureOutcome(status), false, status)
  }
})

test('only a real user message with the authorization marker releases the gate', () => {
  assert.equal(isGenuineUserMessage(synthetic(DEFAULT_AUTHORIZATION_MARKER)), false)
  assert.equal(isGenuineUserMessage(human('hello')), true)
  assert.equal(authorizesDirectImplementation(human('hello')), false)
  assert.equal(authorizesDirectImplementation(synthetic(DEFAULT_AUTHORIZATION_MARKER)), false)
  assert.equal(authorizesDirectImplementation(human(`请处理 ${DEFAULT_AUTHORIZATION_MARKER}`)), true)
})

test('armed lock allows read-only inspection and fails closed for side effects', async () => {
  const gates = new FailureGates()
  gates.arm({ sessionId: 'session-1', runId: 'run-1', status: 'codexFailed', reason: 'upstream 503' })
  assert.equal(gates.status(agent).active, true)
  assert.equal(gates.checkTool(agent, 'read'), undefined)
  assert.equal(gates.checkTool(agent, 'codex_status'), undefined)
  for (const name of ['write', 'edit', 'apply_patch', 'pwsh', 'run_code', 'codex_start', 'codex_cancel', 'subagent', 'decompress', 'compress', 'acp_read_original_image', 'an-unknown-future-tool']) {
    const denial = gates.checkTool(agent, name)
    assert.ok(denial, name)
    assert.equal(denial.info.code, 'CODEX_FAILURE_GATE')
    assert.match(denial.reason, /不得自行接手实现/)
    assert.match(denial.reason, /codex-direct-allow/)
  }
  assert.equal(gates.checkTool({ id: 'another-session' }, 'write'), undefined)
})

test('synthetic or non-authorizing user messages keep the lock; the marker clears only its session', () => {
  const gates = new FailureGates()
  gates.arm({ sessionId: 'session-1', runId: 'run-1', status: 'reviewFailed', reason: 'bad review' })
  assert.equal(gates.onInboxInserted(agent, synthetic('anything')), false)
  assert.equal(gates.onInboxInserted(agent, human('请说明失败原因')), false)
  assert.equal(gates.status(agent).active, true)
  assert.equal(gates.onInboxInserted({ id: 'session-2' }, human(DEFAULT_AUTHORIZATION_MARKER)), false)
  assert.equal(gates.status(agent).active, true)
  assert.equal(gates.onInboxInserted(agent, human(DEFAULT_AUTHORIZATION_MARKER)), true)
  assert.equal(gates.status(agent).active, false)
  assert.equal(gates.checkTool(agent, 'write'), undefined)
})

test('lock and explicit release survive a new FailureGates instance using the same state dir', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'dsh-codex-gate-'))
  try {
    const first = new FailureGates({ stateDir: dir })
    await first.ready
    assert.equal(first.arm({ sessionId: 'session-1', runId: 'run-1', status: 'codexFailed', reason: 'upstream 503' }), true)
    await first._saveChain

    const second = new FailureGates({ stateDir: dir })
    await second.ready
    assert.equal(second.status(agent).active, true)
    assert.equal(second.status(agent).gate.status, 'codexFailed')
    assert.ok(second.checkTool(agent, 'apply_patch'))

    assert.equal(second.onInboxInserted(agent, human(DEFAULT_AUTHORIZATION_MARKER)), true)
    await second._saveChain
    const saved = JSON.parse(await readFile(path.join(dir, 'failure-gates.json'), 'utf8'))
    assert.deepEqual(saved.gates, [])

    const third = new FailureGates({ stateDir: dir })
    await third.ready
    assert.equal(third.status(agent).active, false)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('custom marker is honored and blank falls back to the safe default', () => {
  assert.equal(authorizesDirectImplementation(human('用户明确授权'), '用户明确授权'), true)
  const gates = new FailureGates({ authorizationMarker: '用户明确授权' })
  assert.equal(gates.checkTool(agent, 'write'), undefined)
  gates.arm({ sessionId: 'session-1', runId: 'run-1', status: 'codexFailed' })
  assert.match(gates.checkTool(agent, 'write').reason, /用户明确授权/)
  assert.equal(gates.onInboxInserted(agent, human(DEFAULT_AUTHORIZATION_MARKER)), false)
  assert.equal(gates.onInboxInserted(agent, human('我明确说：用户明确授权')), true)
  assert.equal(new FailureGates({ authorizationMarker: '   ' }).authorizationMarker, DEFAULT_AUTHORIZATION_MARKER)
})
