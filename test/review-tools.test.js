import assert from 'node:assert/strict'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { makeReviewTools } from '../lib/review-tools.js'

function payload(result) {
  const output = typeof result === 'string' ? result : result.content
  const match = output.match(/```json\n([\s\S]*?)\n```/)
  assert.ok(match, `expected JSON result, got ${output}`)
  return JSON.parse(match[1])
}

test('review tools stay within active repo, hide artifacts and enforce allowlisted tests', async t => {
  const tempRepo = await fs.mkdtemp(path.join(os.tmpdir(), 'codex-loop-tools-'))
  t.after(() => fs.rm(tempRepo, { recursive: true, force: true }))
  // Production canonicalizes the submitted repo before creating a run.
  const repo = await fs.realpath(tempRepo)
  await fs.mkdir(path.join(repo, 'node_modules'), { recursive: true })
  await fs.mkdir(path.join(repo, '.git'), { recursive: true })
  await fs.writeFile(path.join(repo, 'a.js'), 'const answer = 42\n')
  await fs.writeFile(path.join(repo, 'a.test.js'), "import test from 'node:test'; import assert from 'node:assert/strict'; test('ok', () => assert.equal(42, 42))\n")
  await fs.writeFile(path.join(repo, 'node_modules', 'hidden.js'), 'hidden\n')
  await fs.writeFile(path.join(repo, '.git', 'HEAD'), 'ref\n')

  const config = {
    review: {
      allowedSideEffectPaths: ['node_modules'],
      testCommands: [
        { name: 'node-tests', command: process.execPath, args: ['--test', '--test-isolation=none', 'a.test.js'], cwd: '.', timeoutMs: 10000 },
      ],
    },
  }
  const service = { reviewTarget(id) { return id === 'active' ? { repo } : null } }
  const tools = Object.fromEntries(makeReviewTools(service, () => config).map(tool => [tool.name, tool]))

  assert.deepEqual(tools.codex_review_list.name, 'codex_review_list')
  const listed = payload(await tools.codex_review_list.execute({ runId: 'active' }))
  assert.deepEqual(listed.entries, ['a.js', 'a.test.js'])
  const read = payload(await tools.codex_review_read.execute({ runId: 'active', path: 'a.js' }))
  assert.match(read.content, /answer = 42/)
  const search = payload(await tools.codex_review_search.execute({ runId: 'active', pattern: 'answer\\s*=\\s*\\d+' }))
  assert.equal(search.matches.length, 1)
  await assert.rejects(() => tools.codex_review_read.execute({ runId: 'active', path: '../outside.txt' }), /越出/)
  await assert.rejects(() => tools.codex_review_read.execute({ runId: 'other', path: 'a.js' }), /没有正在进行/)
  await assert.rejects(() => tools.codex_review_read.execute({ runId: 'active', path: path.join(repo, 'a.js') }), /相对路径/)
  const withoutCommands = Object.fromEntries(makeReviewTools(service, () => ({ review: { ...config.review, testCommands: [] } })).map(tool => [tool.name, tool]))
  const disabled = payload(await withoutCommands.codex_review_test.execute({ runId: 'active' }))
  assert.equal(disabled.enabled, false)
  const ran = payload(await tools.codex_review_test.execute({ runId: 'active', name: 'node-tests' }))
  assert.equal(ran.results[0].exitCode, 0)
  assert.equal(ran.results[0].timedOut, false)
  await assert.rejects(() => tools.codex_review_test.execute({ runId: 'active', name: 'not-allowlisted' }), /允许测试/)
})
